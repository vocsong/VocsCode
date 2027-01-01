/**
 * Tools that Vocs Code's own MCP servers expose read-only. Every permission tier, Plan included,
 * runs these without asking; every other tool from these servers follows the tier like any other
 * change. The list is an allowlist: a tool missing from it (a new or renamed one) is treated as
 * making changes, which is the safe default.
 *
 * Callers must only look a tool up under a server id the app itself built. Built-in ids are
 * reserved (`MCP_BUILTIN_IDS`): a user or repository server with the same name is ignored
 * everywhere, so a tool reached as `mcp__<built-in id>__<tool>` can only come from the built-in.
 * Add a server here when Vocs Code ships a new one, and its read-only tools work on every harness.
 */
export const BUILTIN_READ_ONLY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  // Mirrors READ_ONLY_TOOLS in resources/mcp/vocs-memory.mjs (pinned by tests/resource-mirrors.test.ts).
  'vocs-memory': [
    'knowledge_search', 'knowledge_read', 'knowledge_related', 'knowledge_status', 'session_history_search',
    'intelligence_search', 'intelligence_trace', 'context_compile', 'memory_recall'
  ],
  // `rename` edits source files and `cypher` runs arbitrary graph queries; both follow the tier.
  gitnexus: ['query', 'context', 'impact', 'detect_changes', 'api_impact', 'route_map', 'tool_map', 'shape_check', 'list_repos'],
  // Observation only: anything that clicks, types, launches, records or changes configuration follows the tier.
  'cua-driver': [
    'check_permissions', 'check_for_update', 'debug_window_info', 'get_accessibility_tree', 'get_agent_cursor_state',
    'get_browser_state', 'get_config', 'get_cursor_position', 'get_desktop_state', 'get_recording_state', 'get_screen_size',
    'get_session', 'get_session_state', 'get_window_state', 'health_report', 'list_apps', 'list_sessions', 'list_windows',
    'verify_state', 'zoom'
  ],
  // The exception to "read-only": a bot's own controls, given only to its conversation. They touch no
  // project themselves, and the app authorizes each call against the bot and the turn it runs in.
  'vocs-bots': [
    'start_job', 'add_session', 'list_jobs', 'read_job', 'message_job', 'stop_job', 'request_merge', 'finish_job',
    'project_status', 'remember', 'forget', 'follow_up', 'schedule', 'list_routines', 'delete_routine', 'suggest', 'ask_decision', 'withdraw_decision', 'nothing_to_report',
    // Of a job's builder instead: it says that its commit is ready, and changes nothing.
    'submit_candidate'
  ]
};

/** True when `tool` is a read-only tool of the built-in server `serverId`. */
export function isBuiltinReadOnlyTool(serverId: string, tool: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_READ_ONLY_TOOLS, serverId) && BUILTIN_READ_ONLY_TOOLS[serverId]!.includes(tool);
}

/**
 * For a harness-level tool name of the form `mcp__<server>__<tool>`: true when it names a read-only
 * built-in tool. Servers may contain `__`-free ids only (built-in ids do), so the first `__` after
 * the prefix splits server from tool.
 */
export function isBuiltinReadOnlyMcpName(name: string): boolean {
  const parts = splitMcpName(name);
  return !!parts && isBuiltinReadOnlyTool(parts.server, parts.tool);
}

function splitMcpName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith('mcp__')) return undefined;
  const rest = name.slice('mcp__'.length);
  const split = rest.indexOf('__');
  if (split <= 0) return undefined;
  return { server: rest.slice(0, split), tool: rest.slice(split + 2) };
}
