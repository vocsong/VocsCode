/**
 * Vocs Code MCP bridge extension for pi (loaded with `pi -e <this file>`).
 *
 * This extension reads the app's JSON config path from VOCS_CODE_MCP_CONFIG and consumes
 * runtime-only configuration from VOCS_CODE_MCP_EPHEMERAL. It connects to each server with the dependency-free client in
 * ./mcp-client, and registers every MCP tool with pi as `mcp__<server>__<tool>`. A server
 * that fails to connect or list tools is skipped with a line on stderr (the app surfaces pi
 * stderr); the remaining servers still load.
 *
 * Config shape: { "servers": PiMcpServerConfig[] }
 */

import { readFileSync } from 'node:fs';
import { PiMcpConnection, type PiMcpCallResult, type PiMcpServerConfig, type PiMcpTool } from './mcp-client';

interface PiToolResult {
  content: PiMcpCallResult['content'];
  details?: Record<string, unknown>;
}

interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  /** One line for pi's "Available tools" list. pi omits a custom tool from that list without one. */
  promptSnippet?: string;
  /** Bullets for pi's "Guidelines" list; pi dedupes identical text across tools. */
  promptGuidelines?: string[];
  parameters: object;
  execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<PiToolResult>;
}

interface PiLike {
  registerTool(def: PiToolDefinition): void;
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
}

export interface McpBridgeTool extends PiToolDefinition {
  /**
   * True only for a tool the gate runs in every tier: one on the built-in read-only allowlist
   * (`BUILTIN_READ_ONLY_TOOLS`) or a Mission coordination tool (`MISSION_TOOLS`), of a server whose
   * host-set provenance marker says the definition is that built-in. A server's name or its own
   * readOnly annotation never grants it.
   */
  readOnly: boolean;
}

/** A pi/OpenAI-safe name segment: lowercase, `[a-z0-9_]` only, no leading digit. */
export function sanitizeToolName(name: string): string {
  const mapped = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_');
  const body = mapped || '_';
  return /^[0-9]/.test(body) ? '_' + body : body;
}

export function toolNameFor(serverId: string, toolName: string): string {
  return 'mcp__' + sanitizeToolName(serverId) + '__' + sanitizeToolName(toolName);
}

/** Normalizes an untrusted parsed config, dropping anything missing its transport's required fields. */
export function parseMcpConfig(json: unknown): PiMcpServerConfig[] {
  if (!json || typeof json !== 'object') return [];
  const raw = (json as { servers?: unknown }).servers;
  if (!Array.isArray(raw)) return [];
  const servers: PiMcpServerConfig[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
    const transport = item.transport;
    if (!id) continue;
    if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') continue;
    const command = typeof item.command === 'string' && item.command.trim() ? item.command : undefined;
    const url = typeof item.url === 'string' && item.url.trim() ? item.url : undefined;
    if (transport === 'stdio' && !command) continue;
    if (transport !== 'stdio' && !url) continue;
    const cfg: PiMcpServerConfig = { id, transport };
    if (command) cfg.command = command;
    if (url) cfg.url = url;
    const args = stringArray(item.args);
    if (args) cfg.args = args;
    const env = stringRecord(item.env);
    if (env) cfg.env = env;
    const headers = stringRecord(item.headers);
    if (headers) cfg.headers = headers;
    if (typeof item.timeoutMs === 'number' && Number.isFinite(item.timeoutMs) && item.timeoutMs > 0) cfg.timeoutMs = item.timeoutMs;
    // The host writes this file into its own session directory, and sets `builtin` only on the
    // definitions it built for its own servers; a user or repository definition never carries it.
    if (typeof item.builtin === 'string' && item.builtin) cfg.builtin = item.builtin;
    servers.push(cfg);
  }
  return servers;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Longest snippet handed to pi: the listing is a pointer, not a replacement for the tool's own schema. */
const SNIPPET_MAX = 120;

/**
 * The built-in code-graph server, mirroring `MCP_BUILTIN_IDS` in `src/shared/types.ts`. pi loads this
 * file as a standalone resource, so it cannot import from `src/`.
 */
const CODE_GRAPH_SERVER = 'gitnexus';

/**
 * A nudge rather than a listing: without it the graph tools are visible to the model but nothing
 * suggests reaching for them over grep. Attached to every tool of the server, since pi dedupes.
 */
const CODE_GRAPH_GUIDELINES = [
  'Use the GitNexus code graph (mcp__gitnexus__*) to find symbols, call paths and processes before falling back to grep, find or read'
];

/**
 * One collapsed line for pi's "Available tools" list — pi drops a registered tool from that list
 * entirely when it has no snippet, which is how an injected MCP server ends up invisible in the prompt.
 */
export function promptSnippetFor(description: string | undefined, toolName: string): string {
  const oneLine = (description ?? '').replace(/\s+/g, ' ').trim() || 'MCP tool ' + toolName;
  if (oneLine.length <= SNIPPET_MAX) return oneLine;
  const clipped = oneLine.slice(0, SNIPPET_MAX);
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > SNIPPET_MAX / 2 ? clipped.slice(0, lastSpace) : clipped).trimEnd() + '…';
}

export default async function vocsCodeMcp(pi: PiLike): Promise<void> {
  const registered = await registerMcpTools(pi);
  if (registered) {
    pi.on('session_start', (_event, ctx) => ctx.ui?.notify('VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce: process.env.VOCS_CODE_PI_NONCE, capability: 'mcp', ready: true }), 'info'));
  }
  if (registered || state.gatewayServers?.length) pi.on('session_shutdown', (event) => closeMcpBridge(event?.reason === 'reload'));
}

// The app's own memory server and gateway keys, mirroring src/main/mcp/memory.ts.
const MEMORY_SERVER = 'vocs-memory';
const MEMORY_GATEWAY_URL_ENV = 'VOCS_MEMORY_GATEWAY_URL';
const MEMORY_GATEWAY_TOKEN_ENV = 'VOCS_MEMORY_GATEWAY_TOKEN';
// The Mission mode server and its gateway keys, mirroring src/main/mcp/mission.ts.
const MISSION_SERVER = 'vocs-mission';
const MISSION_GATEWAY_URL_ENV = 'VOCS_MISSION_GATEWAY_URL';
const MISSION_GATEWAY_TOKEN_ENV = 'VOCS_MISSION_GATEWAY_TOKEN';

/** The token-bearing servers the host hands over only through VOCS_CODE_MCP_EPHEMERAL, with their keys. */
const GATEWAY_SERVERS: Readonly<Record<string, { url: string; token: string }>> = {
  [MEMORY_SERVER]: { url: MEMORY_GATEWAY_URL_ENV, token: MEMORY_GATEWAY_TOKEN_ENV },
  [MISSION_SERVER]: { url: MISSION_GATEWAY_URL_ENV, token: MISSION_GATEWAY_TOKEN_ENV }
};

/**
 * The app's built-in server ids, mirroring `MCP_BUILTIN_IDS` in src/shared/types.ts. Their names are
 * reserved in every spelling that folds to the same tool names (see `reservedKey`).
 */
export const BUILTIN_SERVERS: readonly string[] = [CODE_GRAPH_SERVER, MEMORY_SERVER, 'cua-driver', MISSION_SERVER, 'vocs-openrouter'];

/**
 * Tools the app's own built-in servers expose read-only, mirroring `BUILTIN_READ_ONLY_TOOLS` in
 * src/shared/builtin-tools.ts (pi loads this file on its own, so it cannot import from `src/`).
 * Every permission tier, Plan included, runs these without asking; every other tool of these
 * servers follows the tier. tests/pi-mcp-builtin-trust.test.ts pins this copy to the host's.
 */
export const BUILTIN_READ_ONLY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  [MEMORY_SERVER]: [
    'knowledge_search', 'knowledge_read', 'knowledge_related', 'knowledge_status', 'session_history_search',
    'intelligence_search', 'intelligence_trace', 'context_compile', 'memory_recall'
  ],
  [CODE_GRAPH_SERVER]: ['query', 'context', 'impact', 'detect_changes', 'api_impact', 'route_map', 'tool_map', 'shape_check', 'list_repos'],
  'cua-driver': [
    'check_permissions', 'check_for_update', 'debug_window_info', 'get_accessibility_tree', 'get_agent_cursor_state',
    'get_browser_state', 'get_config', 'get_cursor_position', 'get_desktop_state', 'get_recording_state', 'get_screen_size',
    'get_session', 'get_session_state', 'get_window_state', 'health_report', 'list_apps', 'list_sessions', 'list_windows',
    'verify_state', 'zoom'
  ]
};

/** True when `tool` (its MCP name, before sanitizing) is a read-only tool of the built-in `serverId`. */
export function isBuiltinReadOnlyTool(serverId: string, tool: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_READ_ONLY_TOOLS, serverId) && BUILTIN_READ_ONLY_TOOLS[serverId]!.includes(tool);
}

/**
 * Mission mode coordination tools, mirroring `BUILTIN_MISSION_TOOLS` in src/shared/builtin-tools.ts
 * (LEAD_TOOLS, BUILDER_TOOLS then REVIEWER_TOOLS of src/shared/mission-mode.ts). They never touch the workspace, so
 * the gate runs them in every tier, Plan included; the app's gateway lists and accepts only the
 * session's own role's tools. tests/pi-mcp-builtin-trust.test.ts pins this copy to the host's.
 */
export const MISSION_TOOLS: Readonly<Record<string, readonly string[]>> = {
  [MISSION_SERVER]: [
    'start_builder', 'message_builder', 'answer_request', 'list_builders', 'wait_for_builders',
    'builder_diff', 'builder_log', 'record_check', 'run_checks', 'accept_builder', 'stop_builder', 'finish_mission',
    'ask_lead', 'report_done', 'report_blocked', 'land_on_lead',
    'review_diff', 'submit_review'
  ]
};

/** True when `tool` (its MCP name, before sanitizing) is a Mission tool of the built-in `serverId`. */
export function isBuiltinMissionTool(serverId: string, tool: string): boolean {
  return Object.prototype.hasOwnProperty.call(MISSION_TOOLS, serverId) && MISSION_TOOLS[serverId]!.includes(tool);
}

/**
 * Mirrors `mcpIdKey` in src/shared/mcp-ids.ts: case and every run of `-`, `_`, `.` fold together.
 * tests/pi-mcp-builtin-trust.test.ts pins this and the list above to the host's copies.
 */
export function reservedKey(id: string): string {
  return String(id ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** The built-in a name folds onto, if any; mirrors `reservedBuiltinFor` in src/shared/mcp-ids.ts. */
export function reservedBuiltinName(id: string): string | undefined {
  return BUILTIN_SERVERS.find((builtin) => reservedKey(builtin) === reservedKey(id));
}

/** The built-in a definition is, by its host-set provenance and exact id; never by name alone. */
function provenance(cfg: PiMcpServerConfig): string | undefined {
  return cfg.builtin && BUILTIN_SERVERS.includes(cfg.builtin) && cfg.id === cfg.builtin ? cfg.builtin : undefined;
}

/**
 * Drops a server this bridge must not load, with a line on stderr: one whose name folds onto a
 * built-in's without being that built-in, and a second one whose tool names would collide with an
 * earlier server's. Both checks also run in the host; this is the last place they can.
 */
function admitServers(servers: PiMcpServerConfig[]): PiMcpServerConfig[] {
  const seen = new Map<string, string>();
  const admitted: PiMcpServerConfig[] = [];
  for (const cfg of servers) {
    const reserved = reservedBuiltinName(cfg.id);
    if (reserved && provenance(cfg) !== reserved) {
      console.error(`[vocs-code-mcp] skipping MCP server "${cfg.id}": the name is reserved for the built-in ${reserved} server`);
      continue;
    }
    const key = sanitizeToolName(cfg.id);
    const holder = seen.get(key);
    if (holder !== undefined) {
      console.error(`[vocs-code-mcp] skipping MCP server "${cfg.id}": its tool names collide with "${holder}"`);
      continue;
    }
    seen.set(key, cfg.id);
    admitted.push(cfg);
  }
  return admitted;
}

/**
 * State shared by every session in this pi process — the parent and each subagent child. A child is
 * an in-process agent session, so it registers the same tools over the same connections instead of
 * spawning its own copy of every server.
 */
interface BridgeState {
  bridge: Promise<McpBridgeTool[]> | null;
  connections: PiMcpConnection[];
  // Kept only in this process so an extension reload can reconnect without restoring the env.
  gatewayServers?: PiMcpServerConfig[];
}

/** The capability a token-bearing definition carries, for redaction; undefined for any other server. */
function gatewayToken(cfg: PiMcpServerConfig): string | undefined {
  const keys = Object.prototype.hasOwnProperty.call(GATEWAY_SERVERS, cfg.id) ? GATEWAY_SERVERS[cfg.id] : undefined;
  return keys ? cfg.env?.[keys.token] : undefined;
}

/**
 * The runtime-only definitions (memory, Mission): at most one of each, each the app's own by its
 * provenance, over stdio, with its complete URL and token pair. Anything else refuses them all.
 */
function parseEphemeral(raw: string): PiMcpServerConfig[] {
  let injected: PiMcpServerConfig[];
  try { injected = parseMcpConfig(JSON.parse(raw)); }
  catch { throw new Error('Invalid ephemeral MCP configuration.'); }
  const seen = new Set<string>();
  const valid = injected.length >= 1 && injected.length <= Object.keys(GATEWAY_SERVERS).length && injected.every((cfg) => {
    const kind = provenance(cfg);
    const keys = kind && Object.prototype.hasOwnProperty.call(GATEWAY_SERVERS, kind) ? GATEWAY_SERVERS[kind] : undefined;
    if (!kind || !keys || seen.has(kind) || cfg.transport !== 'stdio' || !cfg.env?.[keys.url] || !cfg.env?.[keys.token]) return false;
    seen.add(kind);
    return true;
  });
  if (!valid) throw new Error('Invalid ephemeral MCP configuration.');
  return injected;
}

/** A file-configured definition that carries a gateway variable; the file never may. */
function fileGatewayServer(cfg: PiMcpServerConfig): boolean {
  const reserved = reservedBuiltinName(cfg.id);
  const keys = reserved && Object.prototype.hasOwnProperty.call(GATEWAY_SERVERS, reserved) ? GATEWAY_SERVERS[reserved] : undefined;
  return !!keys && (cfg.env?.[keys.url] !== undefined || cfg.env?.[keys.token] !== undefined);
}
// Pi/Jiti gives separate extension entrypoints separate module caches. A process-wide cache is
// required after the one-use environment capability is consumed (and avoids duplicate servers).
const bridgeKey = Symbol.for('vocs-code.pi.mcp-bridge.v1');
const processState = globalThis as typeof globalThis & { [key: symbol]: BridgeState | undefined };
const state = processState[bridgeKey] ??= { bridge: null, connections: [] };

async function connectBridge(): Promise<McpBridgeTool[]> {
  const configPath = process.env.VOCS_CODE_MCP_CONFIG;
  // Consume before connecting ANY stdio server or shell tool: children must not inherit the token.
  const ephemeral = process.env.VOCS_CODE_MCP_EPHEMERAL;
  delete process.env.VOCS_CODE_MCP_EPHEMERAL;
  for (const keys of Object.values(GATEWAY_SERVERS)) {
    delete process.env[keys.url];
    delete process.env[keys.token];
  }
  let servers: PiMcpServerConfig[] = [];
  if (configPath) {
    try { servers = parseMcpConfig(JSON.parse(readFileSync(configPath, 'utf8'))); }
    catch {
      // A parse error can quote old plaintext configuration.
      console.error(`[vocs-code-mcp] cannot read or parse MCP config at ${configPath}`);
    }
  }
  servers = servers.filter((cfg) => {
    if (!fileGatewayServer(cfg)) return true;
    console.error(`[vocs-code-mcp] skipping file-configured ${reservedBuiltinName(cfg.id) === MISSION_SERVER ? 'Mission' : 'memory'} gateway; restart its Vocs Code session`);
    return false;
  });
  if (ephemeral !== undefined) state.gatewayServers = parseEphemeral(ephemeral);
  servers = admitServers([...(state.gatewayServers ?? []), ...servers]);

  const tools: McpBridgeTool[] = [];
  for (const cfg of servers) {
    const token = gatewayToken(cfg);
    const kind = cfg.id === MISSION_SERVER ? 'Mission' : 'memory';
    let connection: PiMcpConnection;
    try {
      connection = await PiMcpConnection.connect(cfg);
    } catch (error) {
      console.error(`[vocs-code-mcp] skipping MCP server "${cfg.id}": ${token ? `${kind} gateway MCP handshake failed` : errorText(error)}`);
      continue;
    }
    state.connections.push(connection);

    let listed: PiMcpTool[];
    try {
      listed = await connection.listTools();
    } catch (error) {
      console.error(`[vocs-code-mcp] listing tools for MCP server "${cfg.id}" failed${token ? '' : `: ${errorText(error)}`}`);
      continue;
    }

    // Trust follows the host-set provenance, never the server's name or its tool annotations.
    const builtin = provenance(cfg);
    const guidelines = builtin === CODE_GRAPH_SERVER ? CODE_GRAPH_GUIDELINES : undefined;

    for (const tool of listed) {
      const description = tool.description ?? 'MCP tool ' + tool.name + ' from ' + cfg.id;
      const name = toolNameFor(cfg.id, tool.name);
      // Two tool names that fold together would register one name for two tools; keep the first.
      if (tools.some((registered) => registered.name === name)) {
        console.error(`[vocs-code-mcp] skipping MCP tool "${tool.name}" from "${cfg.id}": its name collides with another tool`);
        continue;
      }
      tools.push({
        name,
        label: cfg.id + ': ' + tool.name,
        description,
        promptSnippet: promptSnippetFor(tool.description, tool.name),
        ...(guidelines ? { promptGuidelines: [...guidelines] } : {}),
        parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
        // The allowlists decide, keyed by provenance; the server's own readOnly annotation does not.
        readOnly: !!builtin && (isBuiltinReadOnlyTool(builtin, tool.name) || isBuiltinMissionTool(builtin, tool.name)),
        async execute(_id, params, signal) {
          let result;
          try { result = await connection.callTool(tool.name, params ?? {}, signal); }
          catch (error) {
            // Cancellation must stay an AbortError.
            if (error instanceof Error && error.name === 'AbortError') throw error;
            // The stdio client can append raw stderr (including a clipped credential).
            if (token) throw new Error(`${kind === 'Mission' ? 'Mission' : 'Memory'} gateway MCP request failed.`);
            throw error;
          }
          if (result.isError) {
            const text = result.content.map((part) => part.type === 'text' ? part.text : '').filter(Boolean).join('\n') || 'MCP tool ' + tool.name + ' failed';
            throw new Error(token ? text.replaceAll(token, '[redacted]') : text);
          }
          return { content: result.content, details: { server: cfg.id, tool: tool.name } };
        }
      });
    }
  }
  return tools;
}

/** Connects once per pi process; later callers (children included) get the same tools. */
export function loadMcpBridge(): Promise<McpBridgeTool[]> {
  if (!state.bridge) state.bridge = connectBridge();
  return state.bridge;
}

/** Tool names for a child session's active-tool list. */
export async function mcpToolNames(): Promise<string[]> {
  return (await loadMcpBridge()).map((tool) => tool.name);
}

/**
 * Names the gate runs in every tier, Plan included: the app's own built-in read-only tools and the
 * Mission coordination tools, each only from the definition the app built.
 */
export async function mcpReadOnlyToolNames(): Promise<ReadonlySet<string>> {
  return new Set((await loadMcpBridge()).filter((tool) => tool.readOnly).map((tool) => tool.name));
}

/** Registers every MCP tool into one pi session (the parent, or a subagent child). */
export async function registerMcpTools(pi: PiLike): Promise<number> {
  const tools = await loadMcpBridge();
  for (const tool of tools) pi.registerTool(tool);
  return tools.length;
}

/** Closes the process-wide connections; the parent's shutdown handler is the one caller in practice. */
export function closeMcpBridge(reload = false): void {
  if (!reload) state.gatewayServers = undefined;
  for (const connection of state.connections) {
    try {
      connection.close();
    } catch {
      /* a connection that already exited is fine */
    }
  }
  state.connections = [];
  state.bridge = null;
}
