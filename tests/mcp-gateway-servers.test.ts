import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GATEWAY_ENV_NAMES, gatewayBridgeFor } from '../src/main/harness/claude-gateway-mcp';
import { preparePiLaunch } from '../src/main/harness/pi-launch';
import { resolveForSession } from '../src/main/mcp';
import { defaultSettings } from '../src/main/settings';
import { MCP_BUILTIN_IDS } from '../src/shared/types';
import type { McpServerDef, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

// Reuse a reserved id for the synthetic second gateway, without adding a production built-in.
const second = vi.hoisted(() => ({
  id: 'cua-driver', urlEnv: 'TEST_GATEWAY_URL', credentialEnv: 'TEST_GATEWAY_TOKEN', label: 'test', title: 'Test'
}));
vi.mock('../src/main/mcp/gateway-servers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/mcp/gateway-servers')>();
  return { ...actual, GATEWAY_SERVERS: [...actual.GATEWAY_SERVERS, second] };
});
vi.mock('../src/main/pi-agents', () => ({ installPiAgentOverrides: vi.fn() }));

const credential = 'test-session-capability';
const fakeDef: McpServerDef = {
  id: second.id, builtin: 'cua-driver', transport: 'stdio', command: process.execPath,
  env: { [second.urlEnv]: 'http://127.0.0.1:9', [second.credentialEnv]: credential }
};
vi.mock('../src/main/mcp/cua', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/mcp/cua')>(),
  cuaBaseDef: () => fakeDef
}));

afterEach(() => vi.unstubAllEnvs());

it('keeps gateway ids reserved and the standalone Pi mirror in sync', async () => {
  const { GATEWAY_SERVERS } = await vi.importActual<typeof import('../src/main/mcp/gateway-servers')>('../src/main/mcp/gateway-servers');
  const { GATEWAY_SERVERS: piMirror } = await import('../resources/pi/vocs-code-mcp');
  expect(MCP_BUILTIN_IDS).toEqual(expect.arrayContaining(GATEWAY_SERVERS.map(({ id }) => id)));
  expect(piMirror).toEqual(Object.fromEntries(GATEWAY_SERVERS.map(({ id, urlEnv, credentialEnv }) => [id, { url: urlEnv, token: credentialEnv }])));
});

it('routes a second gateway through Pi and Claude without persisting its credential', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'vocs-mcp-gateways-'));
  try {
    const settings = defaultSettings();
    settings.mcpDisabledBuiltins = ['gitnexus', 'vocs-memory'];
    const servers = await resolveForSession({ settings, cwd, projectRoot: cwd, harness: 'pi' }, { getSecret: async () => undefined });
    expect(servers.map(({ def }) => def.id)).toEqual([second.id]);
    expect.soft(servers.map(({ secretEnvKeys }) => secretEnvKeys)).toEqual([[second.credentialEnv]]);
    expect.soft(gatewayBridgeFor(fakeDef)).toEqual(second);
    expect.soft(gatewayBridgeFor({ ...fakeDef, env: { [second.credentialEnv]: '' } })).toEqual(second);
    expect.soft(gatewayBridgeFor({ ...fakeDef, env: {} })).toBeUndefined();
    expect.soft([...GATEWAY_ENV_NAMES]).toEqual(expect.arrayContaining([second.urlEnv, second.credentialEnv]));

    vi.stubEnv(second.urlEnv, 'inherited-url');
    vi.stubEnv(second.credentialEnv, 'inherited-credential');
    const launch = await preparePiLaunch(makeTestHarnessContext({
      session: () => ({ cwd, config: { projectRoot: cwd, harness: 'pi' }, harnessRef: {} }) as SessionMeta,
      settings: () => settings,
      mcpServers: async () => servers,
      runtime: { resolve: () => ({ path: process.execPath }), resource: (...parts: string[]) => path.join(cwd, ...parts) },
      sessionDir: cwd
    }), { extensionNonce: 'test-nonce', fastModeRequested: false });
    expect.soft(launch.env.VOCS_CODE_MCP_EPHEMERAL).toBe(JSON.stringify({ servers: servers.map(({ def }) => def) }));
    expect.soft(launch.env.VOCS_CODE_MCP_CONFIG).toBeUndefined();
    expect.soft(launch.env[second.urlEnv]).toBeUndefined();
    expect.soft(launch.env[second.credentialEnv]).toBeUndefined();
    expect.soft(launch.args.join(' ')).not.toContain(credential);
    await expect(access(path.join(cwd, 'pi', 'mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
