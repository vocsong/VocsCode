/**
 * Cross-harness plan checklists (`kind: 'plan'`) and human-readable tool-card titles (`item.title`)
 * across Claude, Codex app-server, Pi, and Native.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SessionEvent, SessionMeta, TranscriptItem } from '../src/shared/types';
import type { HarnessContext } from '../src/main/harness/types';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import { PiAdapter } from '../src/main/harness/pi';
import { NativeAdapter } from '../src/main/harness/native';
import { NATIVE_TOOLS } from '../src/main/harness/native/tools';
import { buildSystemPrompt } from '../src/main/harness/native/prompt';
import { defaultSettings } from '../src/main/settings';
import { sessionUsageStats } from '../src/renderer/src/session-usage';
import { makeTestHarnessContext } from './support/harness-context';

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
  turns: 0
};

function stubCtx(harness: SessionMeta['config']['harness'], permissionMode: SessionMeta['config']['permissionMode'] = 'ask') {
  const events: SessionEvent[] = [];
  const meta: SessionMeta = {
    id: `s_${harness}`,
    title: 't',
    createdAt: 0,
    updatedAt: 0,
    config: { harness, projectRoot: process.cwd(), permissionMode },
    cwd: process.cwd(),
    status: 'idle',
    harnessRef: {},
    usage: { ...ZERO_USAGE }
  };
  const requestApproval = vi.fn(async () => ({ optionId: 'deny' }) as never);
  const ctx: HarnessContext = makeTestHarnessContext({
    sessionId: meta.id,
    session: () => meta,
    settings: () => defaultSettings(),
    runtime: {},
    permissionMode: () => meta.config.permissionMode,
    effort: () => undefined,
    getApiKey: async () => undefined,
    emit: (e: SessionEvent) => events.push(e),
    requestApproval,
    updateRef: () => {},
    updateMeta: () => {},
    log: () => {},
    readJson: async () => null,
    writeJson: async () => {}
  });
  return { ctx, events, meta, requestApproval };
}

const upserts = (events: SessionEvent[]): TranscriptItem[] =>
  events
    .filter((e): e is Extract<SessionEvent, { type: 'item.upsert' }> => e.type === 'item.upsert')
    .map((e) => e.item);

const planItems = (events: SessionEvent[]): Extract<TranscriptItem, { kind: 'plan' }>[] =>
  upserts(events).filter((i): i is Extract<TranscriptItem, { kind: 'plan' }> => i.kind === 'plan');

const toolItem = (events: SessionEvent[], id: string): Extract<TranscriptItem, { kind: 'tool' }> | undefined =>
  upserts(events)
    .filter((i): i is Extract<TranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.id === id)
    .at(-1);

describe('Claude plan checklists and readable tool titles', () => {
  const feed = (a: ClaudeAdapter, msg: Record<string, unknown>) =>
    (a as unknown as { handle: (m: unknown, q: unknown) => void }).handle(msg as never, null);

  it('translates TodoWrite into unique per-turn kind:plan items across turns and restarts, ignoring subagents', () => {
    const { ctx, events } = stubCtx('claude');
    const a = new ClaudeAdapter(ctx);

    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'tu_todo_1',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: 'Inspect parser', status: 'in_progress' },
                { content: 'Add tests', status: 'pending', priority: 'high' }
              ]
            }
          }
        ]
      }
    });

    // Nested subagent TodoWrite must not overwrite the main session checklist.
    feed(a, {
      type: 'assistant',
      parent_tool_use_id: 'tu_agent_1',
      message: {
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [
          {
            type: 'tool_use',
            id: 'tu_sub_todo',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Subagent scratch', status: 'in_progress' }] }
          }
        ]
      }
    });

    // Second update in the same turn reuses the same plan item ID.
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'tu_todo_2',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: 'Inspect parser', status: 'completed' },
                { content: 'Add tests', status: 'in_progress' }
              ]
            }
          }
        ]
      }
    });

    // End turn 1, start turn 2 -> fresh plan item ID so turn 1 stays intact.
    feed(a, { type: 'result', subtype: 'success', duration_ms: 200 });
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'tu_todo_3',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Ship PR', status: 'in_progress' }] }
          }
        ]
      }
    });

    // A brand-new adapter instance (simulating restart/resume/fork) must not collide with earlier plan IDs.
    const restarted = new ClaudeAdapter(ctx);
    feed(restarted, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'tu_todo_4',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Post-restart task', status: 'pending' }] }
          }
        ]
      }
    });

    const plans = planItems(events);
    expect(plans).toHaveLength(4);
    expect(plans[0].entries).toEqual([
      { content: 'Inspect parser', status: 'in_progress' },
      { content: 'Add tests', status: 'pending', priority: 'high' }
    ]);
    expect(plans[1].id).toBe(plans[0].id);
    expect(plans[1].entries).toEqual([
      { content: 'Inspect parser', status: 'completed' },
      { content: 'Add tests', status: 'in_progress' }
    ]);
    expect(plans[2].id).not.toBe(plans[0].id);
    expect(plans[3].id).not.toBe(plans[0].id);
    expect(plans[3].id).not.toBe(plans[2].id);
  });

  it('tracks parallel TaskCreate without provisional-ID collisions, handles JSON/error results, TaskUpdate rollbacks, and subagent isolation', () => {
    const { ctx, events } = stubCtx('claude');
    const a = new ClaudeAdapter(ctx);

    // Task A gets real ID 1; a nested subagent TaskCreate consumes real ID 2 (ignored in main checklist).
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'tool_use', id: 'tc_a', name: 'TaskCreate', input: { subject: 'Task A' } }]
      }
    });
    feed(a, {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_a', content: 'Task #1 created' }] }
    });
    feed(a, {
      type: 'assistant',
      parent_tool_use_id: 'tu_agent_1',
      message: {
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [
          { type: 'tool_use', id: 'tc_sub', name: 'TaskCreate', input: { subject: 'Subagent task' } },
          { type: 'tool_use', id: 'tu_sub', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }
        ]
      }
    });

    // Two parallel main-thread creates whose real IDs (3 and 4) are ahead of the local count,
    // plus one create that errors and one JSON-formatted result.
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          { type: 'tool_use', id: 'tc_b', name: 'TaskCreate', input: { subject: 'Task B' } },
          { type: 'tool_use', id: 'tc_c', name: 'TaskCreate', input: { subject: 'Task C' } },
          { type: 'tool_use', id: 'tc_err', name: 'TaskCreate', input: { subject: 'Will fail' } }
        ]
      }
    });
    feed(a, {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tc_b', content: 'Task #3 created successfully: Task B' },
          { type: 'tool_result', tool_use_id: 'tc_c', content: JSON.stringify({ taskId: '4' }) },
          { type: 'tool_result', tool_use_id: 'tc_err', is_error: true, content: 'Validation failed' }
        ]
      }
    });

    // Update Task B (#3) with a new subject + completed, Task C (#4) to in_progress.
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          { type: 'tool_use', id: 'tu_b', name: 'TaskUpdate', input: { taskId: '3', subject: 'Task B renamed', status: 'completed' } },
          { type: 'tool_use', id: 'tu_c', name: 'TaskUpdate', input: { taskId: '4', status: 'in_progress' } }
        ]
      }
    });
    feed(a, {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'Updated' },
          { type: 'tool_result', tool_use_id: 'tu_c', content: 'Updated' }
        ]
      }
    });

    expect(planItems(events).at(-1)?.entries).toEqual([
      { content: 'Task A', status: 'pending' },
      { content: 'Task B renamed', status: 'completed' },
      { content: 'Task C', status: 'in_progress' }
    ]);

    // A failing TaskUpdate rolls back to the prior status.
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'tool_use', id: 'tu_fail', name: 'TaskUpdate', input: { taskId: '4', status: 'completed' } }]
      }
    });
    feed(a, {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_fail', is_error: true, content: 'Rejected' }] }
    });
    expect(planItems(events).at(-1)?.entries).toEqual([
      { content: 'Task A', status: 'pending' },
      { content: 'Task B renamed', status: 'completed' },
      { content: 'Task C', status: 'in_progress' }
    ]);

    // Deleting a task removes it from the checklist.
    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'tool_use', id: 'tu_del', name: 'TaskUpdate', input: { taskId: '4', status: 'deleted' } }]
      }
    });
    expect(planItems(events).at(-1)?.entries).toEqual([
      { content: 'Task A', status: 'pending' },
      { content: 'Task B renamed', status: 'completed' }
    ]);
  });

  it('populates stable readable item.title labels so Usage groups repeated subagent calls together', () => {
    const { ctx, events, meta } = stubCtx('claude');
    const a = new ClaudeAdapter(ctx);

    feed(a, {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [
          { type: 'tool_use', id: 't_read', name: 'Read', input: { file_path: 'src/app.ts' } },
          { type: 'tool_use', id: 't_edit', name: 'Edit', input: { file_path: 'src/app.ts' } },
          { type: 'tool_use', id: 't_glob', name: 'Glob', input: { pattern: '**/*.ts' } },
          { type: 'tool_use', id: 't_grep', name: 'Grep', input: { pattern: 'foo' } },
          { type: 'tool_use', id: 't_web', name: 'WebSearch', input: { query: 'vitest' } },
          { type: 'tool_use', id: 't_mcp', name: 'mcp__vocs-memory__knowledge_search', input: { query: 'events' } },
          { type: 'tool_use', id: 't_agent_1', name: 'Agent', input: { description: 'Audit auth flow', prompt: 'Check auth' } },
          { type: 'tool_use', id: 't_agent_2', name: 'Agent', input: { description: 'Check CSS layers', prompt: 'Check css' } },
          { type: 'tool_use', id: 't_bash', name: 'Bash', input: { command: 'npm test' } }
        ]
      }
    });

    expect(toolItem(events, 't_read')?.title).toBe('Read file');
    expect(toolItem(events, 't_edit')?.title).toBe('Edit file');
    expect(toolItem(events, 't_glob')?.title).toBe('Find files');
    expect(toolItem(events, 't_grep')?.title).toBe('Search files');
    expect(toolItem(events, 't_web')?.title).toBe('Web search');
    expect(toolItem(events, 't_mcp')?.title).toBe('vocs-memory: knowledge search');
    // Fixed verb-noun title avoids duplicating `summary` and keeps Usage panel aggregation intact.
    expect(toolItem(events, 't_agent_1')?.title).toBe('Run subagent');
    expect(toolItem(events, 't_agent_1')?.summary).toBe('Audit auth flow');
    expect(toolItem(events, 't_agent_2')?.title).toBe('Run subagent');
    expect(toolItem(events, 't_bash')?.title).toBe('Run command');

    const usage = sessionUsageStats(meta, upserts(events));
    const subagentRow = usage.tools.byName.find((row) => row.name === 'Run subagent');
    expect(subagentRow?.calls).toBe(2);
  });
});

describe('Codex app-server plan checklists and readable tool titles', () => {
  function codexFixture() {
    const { ctx, events } = stubCtx('codex');
    const adapter = new CodexAppServerAdapter(ctx);
    const notifications = new Map<string, (params: unknown) => void>();
    const rpc = {
      request: vi.fn(async () => ({})),
      onNotification: (method: string, handler: (params: unknown) => void) => notifications.set(method, handler),
      onServerRequest: vi.fn()
    };
    (adapter as unknown as { rpc: unknown; threadId: string }).rpc = rpc;
    (adapter as unknown as { threadId: string }).threadId = 'thread-main';
    (adapter as unknown as { wireNotifications: (c: unknown) => void }).wireNotifications(rpc);
    const notify = (method: string, params: Record<string, unknown>) =>
      notifications.get(method)?.({ threadId: 'thread-main', ...params });
    return { events, notify };
  }

  it('maps turn/plan/updated to kind:plan scoped by turnId, handles empty clear, and ignores child threads', () => {
    const { events, notify } = codexFixture();

    notify('turn/plan/updated', {
      turnId: 'turn-1',
      explanation: 'Starting implementation',
      plan: [
        { step: 'Read adapter', status: 'completed' },
        { step: 'Wire plan events', status: 'inProgress' },
        { step: 'Run tests', status: 'pending' }
      ]
    });

    // Clearing an existing plan updates it in place.
    notify('turn/plan/updated', { turnId: 'turn-1', explanation: null, plan: [] });

    // Child thread plan update must be ignored.
    notify('turn/plan/updated', {
      threadId: 'thread-child',
      turnId: 'turn-child',
      explanation: null,
      plan: [{ step: 'Child step', status: 'inProgress' }]
    });

    // Second turn gets a distinct plan item ID.
    notify('turn/plan/updated', {
      turnId: 'turn-2',
      explanation: null,
      plan: [{ step: 'Verify PR', status: 'inProgress' }]
    });

    // Missing turnId falls back to a unique generated plan ID rather than colliding with 'plan'.
    notify('turn/plan/updated', {
      explanation: null,
      plan: [{ step: 'Fallback step', status: 'pending' }]
    });

    const plans = planItems(events);
    expect(plans).toHaveLength(4);
    expect(plans[0].id).toBe('plan_turn-1');
    expect(plans[0].entries).toEqual([
      { content: 'Read adapter', status: 'completed' },
      { content: 'Wire plan events', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' }
    ]);
    expect(plans[1].id).toBe('plan_turn-1');
    expect(plans[1].entries).toEqual([]);
    expect(plans[2].id).toBe('plan_turn-2');
    expect(plans[2].entries).toEqual([{ content: 'Verify PR', status: 'in_progress' }]);
    expect(plans[3].id).toMatch(/^plan_/);
    expect(plans[3].id).not.toBe('plan_turn-1');
    expect(plans[3].id).not.toBe('plan_turn-2');
  });

  it('populates readable item.title labels on Codex tool items', () => {
    const { events, notify } = codexFixture();

    notify('item/started', {
      item: {
        type: 'fileChange',
        id: 'fc_1',
        status: 'inProgress',
        changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '+a' }]
      }
    });
    notify('item/started', {
      item: {
        type: 'mcpToolCall',
        id: 'mcp_1',
        server: 'vocs-memory',
        tool: 'knowledge_search',
        status: 'inProgress',
        arguments: { query: 'plan' },
        result: null,
        error: null,
        durationMs: null
      }
    });
    notify('item/started', {
      item: {
        type: 'dynamicToolCall',
        id: 'dyn_1',
        tool: 'fetch_status',
        arguments: { id: 1 },
        status: 'inProgress',
        contentItems: null,
        success: null
      }
    });
    notify('item/started', {
      item: { type: 'webSearch', id: 'ws_1', query: 'codex app server' }
    });
    notify('item/started', {
      item: {
        type: 'commandExecution',
        id: 'cmd_1',
        command: 'npm test',
        cwd: process.cwd(),
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null
      }
    });
    notify('item/started', {
      item: {
        type: 'collabAgentToolCall',
        id: 'ag_1',
        tool: 'spawn_agent',
        description: 'Inspect renderer styles'
      }
    });

    expect(toolItem(events, 'fc_1')?.title).toBe('Apply patch');
    expect(toolItem(events, 'mcp_1')?.title).toBe('vocs-memory: knowledge search');
    expect(toolItem(events, 'dyn_1')?.title).toBe('Fetch status');
    expect(toolItem(events, 'ws_1')?.title).toBe('Web search');
    expect(toolItem(events, 'cmd_1')?.title).toBe('Run command');
    expect(toolItem(events, 'ag_1')?.title).toBe('Run subagent');
    expect(toolItem(events, 'ag_1')?.summary).toBe('Inspect renderer styles');
  });
});

describe('Pi readable tool titles and MCP hint', () => {
  const feed = (a: PiAdapter, ev: Record<string, unknown>) =>
    (a as unknown as { handleLine: (line: string) => void }).handleLine(JSON.stringify(ev));

  it('populates readable item.title labels on Pi built-in, MCP, and subagent tools', () => {
    const { ctx, events } = stubCtx('pi');
    const a = new PiAdapter(ctx);

    feed(a, { type: 'tool_execution_start', toolCallId: 'p_read', toolName: 'read', args: { path: 'src/a.ts' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_edit', toolName: 'edit', args: { path: 'src/a.ts' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_write', toolName: 'write', args: { path: 'src/b.ts' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_grep', toolName: 'grep', args: { pattern: 'foo' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_ls', toolName: 'ls', args: { path: 'src' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_bash', toolName: 'bash', args: { command: 'npm test' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_mcp', toolName: 'mcp__gitnexus__query', args: { query: 'auth' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_sub', toolName: 'subagent', args: { description: 'Research tests' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_sub_res', toolName: 'subagent_result', args: { runId: 'r1' } });
    feed(a, { type: 'tool_execution_start', toolCallId: 'p_sub_steer', toolName: 'subagent_steer', args: { runId: 'r1' } });

    expect(toolItem(events, 'p_read')?.title).toBe('Read file');
    expect(toolItem(events, 'p_edit')?.title).toBe('Edit file');
    expect(toolItem(events, 'p_write')?.title).toBe('Write file');
    expect(toolItem(events, 'p_grep')?.title).toBe('Search files');
    expect(toolItem(events, 'p_ls')?.title).toBe('List directory');
    expect(toolItem(events, 'p_bash')?.title).toBe('Run command');
    expect(toolItem(events, 'p_mcp')?.title).toBe('gitnexus: query');
    expect(toolItem(events, 'p_mcp')?.hint).toBe('mcp');
    expect(toolItem(events, 'p_sub')?.title).toBe('Run subagent');
    expect(toolItem(events, 'p_sub_res')?.title).toBe('Get subagent result');
    expect(toolItem(events, 'p_sub_steer')?.title).toBe('Steer subagent');
  });
});

describe('Native update_plan tool, MCP hint, and readable tool titles', () => {
  it('registers update_plan as a non-mutating tool and documents it in the native prompt', async () => {
    const def = NATIVE_TOOLS.find((t) => t.name === 'update_plan');
    expect(def).toBeDefined();
    expect(def?.mutating).toBe(false);
    expect(def?.isEdit).toBe(false);

    const prompt = await buildSystemPrompt(process.cwd(), {
      planMode: false,
      model: { provider: 'deepseek', model: 'deepseek-v4-flash' }
    });
    expect(prompt).toContain('update_plan');
  });

  it('executes update_plan without prompting in plan mode, validates all entries, reuses ID per turn, avoids restart collisions, and labels MCP tools', async () => {
    const { ctx, events, requestApproval } = stubCtx('native', 'plan');
    const a = new NativeAdapter(ctx);
    // Attach one read-only MCP tool stub to verify `hint: 'mcp'` and server-qualified title.
    (a as unknown as { mcp: unknown }).mcp = {
      tools: [
        {
          name: 'mcp__vocs_memory__knowledge_search',
          serverId: 'vocs-memory',
          toolName: 'knowledge_search',
          description: 'Search wiki',
          parameters: { type: 'object' },
          mutating: false,
          isEdit: false,
          call: vi.fn(async () => ({ output: 'found', isError: false }))
        }
      ]
    };

    const execTool = (adapter: NativeAdapter) =>
      (
        adapter as unknown as {
          executeTool: (
            call: { id: string; name: string; args: Record<string, unknown> },
            signal: AbortSignal
          ) => Promise<{ output: string; isError?: boolean }>;
        }
      ).executeTool.bind(adapter);

    const run = execTool(a);
    const ac = new AbortController();

    const res1 = await run(
      {
        id: 'n_plan_1',
        name: 'update_plan',
        args: {
          steps: [
            { content: 'Read schema', status: 'completed' },
            { content: 'Implement endpoint', status: 'in_progress' },
            { content: 'Run tests', status: 'pending' }
          ]
        }
      },
      ac.signal
    );
    expect(res1.isError).toBeFalsy();
    expect(res1.output).toContain('1/3');
    expect(requestApproval).not.toHaveBeenCalled();

    // Second call in the same turn reuses the same plan ID.
    const res2 = await run(
      {
        id: 'n_plan_2',
        name: 'update_plan',
        args: {
          steps: [
            { content: 'Read schema', status: 'completed' },
            { content: 'Implement endpoint', status: 'completed' },
            { content: 'Run tests', status: 'in_progress' }
          ]
        }
      },
      ac.signal
    );
    expect(res2.isError).toBeFalsy();

    // Reject empty array and partially malformed entries rather than silently dropping steps.
    const empty = await run({ id: 'n_plan_empty', name: 'update_plan', args: { steps: [] } }, ac.signal);
    expect(empty.isError).toBe(true);
    const partial = await run(
      {
        id: 'n_plan_partial',
        name: 'update_plan',
        args: { steps: [{ content: 'Valid', status: 'pending' }, { content: '   ', status: 'pending' }] }
      },
      ac.signal
    );
    expect(partial.isError).toBe(true);

    // A fresh adapter instance (restart/resume/fork) emits a distinct plan ID.
    const restarted = new NativeAdapter(ctx);
    await execTool(restarted)(
      { id: 'n_plan_3', name: 'update_plan', args: { steps: [{ content: 'Resume work', status: 'in_progress' }] } },
      ac.signal
    );

    // Readable titles + MCP hint.
    await run({ id: 'n_ls', name: 'list_dir', args: { path: '.' } }, ac.signal);
    await run({ id: 'n_mcp', name: 'mcp__vocs_memory__knowledge_search', args: { query: 'plan' } }, ac.signal);

    const plans = planItems(events);
    expect(plans).toHaveLength(3);
    expect(plans[1].id).toBe(plans[0].id);
    expect(plans[2].id).not.toBe(plans[0].id);
    expect(toolItem(events, 'n_plan_1')?.title).toBe('Update plan');
    expect(toolItem(events, 'n_ls')?.title).toBe('List directory');
    expect(toolItem(events, 'n_mcp')?.title).toBe('vocs-memory: knowledge search');
    expect(toolItem(events, 'n_mcp')?.hint).toBe('mcp');
  });
});
