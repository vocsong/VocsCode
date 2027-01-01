/**
 * Pi and the standalone MCP servers load files from `resources/` without the app, so those files keep
 * hand-made copies of the app's lists and rules. Each copy is compared with its source here. When one
 * fails, find out which side is right before changing a safety rule.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DANGEROUS } from '../resources/pi/subagent-gate';
import { LIMITS as PI_RUN_LIMITS } from '../resources/pi/subagent-runs';
import * as bridge from '../resources/pi/vocs-code-mcp';
import { DANGEROUS_COMMAND_PATTERNS } from '../src/main/harness/types';
import { GATEWAY_SERVERS } from '../src/main/mcp/gateway-servers';
import { MEMORY_GATEWAY_TOKEN_ENV, MEMORY_GATEWAY_URL_ENV, VOCS_MEMORY_SERVER_ID } from '../src/main/mcp/memory';
import { LIMITS } from '../src/main/subagent-runs';
import { BUILTIN_READ_ONLY_TOOLS, isBuiltinReadOnlyTool } from '../src/shared/builtin-tools';
import { mcpIdKey, reservedBuiltinFor } from '../src/shared/mcp-ids';
import { MCP_BUILTIN_IDS } from '../src/shared/types';

const patterns = (list: readonly RegExp[]) => list.map(String);

/** The source text `pattern` finds in `file`; a copy that was renamed or removed fails here, not silently. */
function source(file: string, pattern: RegExp): string {
  const found = pattern.exec(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))?.[0];
  if (!found) throw new Error(`${file} no longer has ${pattern}`);
  return found;
}

describe('resources/pi/vocs-code-mcp.ts', () => {
  it('has the built-in server ids of src/shared/types.ts', () => {
    expect([...bridge.BUILTIN_SERVERS].sort()).toEqual([...MCP_BUILTIN_IDS].sort());
  });

  it('has the read-only tools of src/shared/builtin-tools.ts, and looks them up the same way', () => {
    expect(bridge.BUILTIN_READ_ONLY_TOOLS).toEqual(BUILTIN_READ_ONLY_TOOLS);
    for (const [server, tool] of [['gitnexus', 'query'], ['gitnexus', 'rename'], ['notes', 'query'], ['constructor', 'name'], ['vocs-merge', 'request_pr_merge']] as const) {
      expect(bridge.isBuiltinReadOnlyTool(server, tool), `${server} ${tool}`).toBe(isBuiltinReadOnlyTool(server, tool));
    }
  });

  it('has the gateway servers of src/main/mcp/gateway-servers.ts and the memory keys of memory.ts', () => {
    expect(bridge.GATEWAY_SERVERS).toEqual(Object.fromEntries(GATEWAY_SERVERS.map(({ id, urlEnv, credentialEnv }) => [id, { url: urlEnv, token: credentialEnv }])));
    expect(bridge.GATEWAY_SERVERS[VOCS_MEMORY_SERVER_ID]).toEqual({ url: MEMORY_GATEWAY_URL_ENV, token: MEMORY_GATEWAY_TOKEN_ENV });
  });

  it('folds and reserves names as src/shared/mcp-ids.ts does', () => {
    for (const id of [...MCP_BUILTIN_IDS, 'Vocs.Memory', '__VOCS--bots__', 'git-nexus', 'GitNexus', 'cua_driver', 'notes', 'é', '']) {
      expect(bridge.reservedKey(id), id).toBe(mcpIdKey(id));
      expect(bridge.reservedBuiltinName(id), id).toBe(reservedBuiltinFor(id));
    }
  });
});

it('resources/pi/subagent-gate.ts has the dangerous commands of src/main/harness/types.ts', () => {
  expect(patterns(DANGEROUS)).toEqual(patterns(DANGEROUS_COMMAND_PATTERNS));
});

it.each([
  ['misleading', /^function misleading\([\s\S]*?\n\}$/m],
  ['leadsAway', /^const leadsAway = .*$/m]
])('resources/pi/review-gate.ts has the %s rule of src/main/review/gate.ts', (_rule, pattern) => {
  expect(source('resources/pi/review-gate.ts', pattern)).toBe(source('src/main/review/gate.ts', pattern));
});

it('resources/pi/subagent-runs.ts has the caps of src/main/subagent-runs.ts', () => {
  expect(PI_RUN_LIMITS).toEqual(LIMITS);
});

describe('resources/mcp/vocs-memory.mjs', () => {
  const file = 'resources/mcp/vocs-memory.mjs';

  it('declares the read-only tools of src/shared/builtin-tools.ts', () => {
    const declared = source(file, /^const READ_ONLY_TOOLS = new Set\(\[[^\]]*\]\)/m);
    expect([...declared.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()).toEqual([...BUILTIN_READ_ONLY_TOOLS[VOCS_MEMORY_SERVER_ID] ?? []].sort());
  });

  it('has the secret patterns of src/shared/analytics/text.ts', () => {
    const rows = (from: string) => source(from, /^const SECRET_PATTERNS\b[\s\S]*?^\];$/m).split('\n').slice(1);
    expect(rows(file)).toEqual(rows('src/shared/analytics/text.ts'));
  });
});
