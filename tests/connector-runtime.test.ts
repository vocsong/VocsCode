import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { connectors, definition } from '../src/shared/connectors';
import { HARNESSES } from '../src/shared/harness-meta';
import { defaultSettings } from '../src/main/settings';
import { resolveForSession } from '../src/main/mcp';
import { connectServer } from '../src/main/mcp/client';
import { createNativeMcpOAuth } from '../src/main/mcp/oauth';
import { activeConnectors, connectorAccess, reconcileConnectors } from '../src/main/mcp/connector-access';

it('discovers and calls through the shared broker without handing out the upstream credential', async () => {
  const c = connectors.find(item => item.scope === 'read');
  if (!c) throw new Error('No read connector');
  const def = definition(c);
  const cwd = await mkdtemp(path.join(tmpdir(), 'connector-runtime-'));
  const settings = { ...defaultSettings(), mcpServers: [def] };
  const upstream = 'credential-canary';
  const oauth = createNativeMcpOAuth({ resource: c.url, issuer: new URL(c.url).origin, scopes: ['read'], openExternal: async () => { throw new Error('Not a browser test'); },
    fetch: async (url, init) => {
      expect(String(url)).toBe(c.url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${upstream}`);
      const { id, method } = JSON.parse(String(init?.body));
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'fixture answer' }] };
      return Response.json({ jsonrpc: '2.0', id, result });
    } });
  oauth.credentialSnapshot = () => ({ token: { access_token: upstream, token_type: 'bearer' }, expiresAt: Date.now() + 60_000 });
  const access = await connectorAccess(c, oauth);
  activeConnectors.set(c.id, access);
  const scope = { cwd, projectRoot: cwd, settings, harness: 'pi' as const, fullAuto: true };
  const deps = { getSecret: async () => undefined };
  try {
    expect((await fetch(String(access.def.url), { method: 'POST' })).status).toBe(403);
    for (const { id: harness } of HARNESSES) {
      const resolved = (await resolveForSession({ ...scope, harness }, deps)).find(s => s.def.id === c.id);
      expect(resolved?.def.url).toBe(access.def.url);
      expect(JSON.stringify(resolved)).not.toContain(upstream);
    }
    const client = await connectServer(access.def, {});
    try {
      expect(client.tools.map(t => t.name)).toEqual(['lookup']);
      expect((await client.call('lookup', {})).output).toContain('fixture answer');
    } finally { await client.close(); }
    await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { [c.id]: { url: c.url } } }));
    const override = await resolveForSession({ ...scope, settings: { ...settings, mcpProjectState: { [cwd]: { enabledRepo: [c.id] } } } }, deps);
    expect(override.find(s => s.def.id === c.id)?.def.headers).toBeUndefined();
    reconcileConnectors([{ ...def, disabled: true }]);
    expect((await resolveForSession(scope, deps)).some(s => s.def.id === c.id)).toBe(false);
    await expect(fetch(String(access.def.url), { headers: access.def.headers })).rejects.toThrow();
  } finally {
    reconcileConnectors([]);
    await rm(cwd, { recursive: true, force: true });
  }
});
