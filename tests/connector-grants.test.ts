import { expect, it, vi } from 'vitest';
import { connectors } from '../src/shared/connectors';
import { providerSecrets } from '../src/main/secret-ids';
import { connectorVaultId, forgetInactive, rememberGrant, restoreGrant } from '../src/main/mcp/connector-grants';
import { createNativeMcpOAuth } from '../src/main/mcp/oauth';

const c = connectors.find(item => item.name === 'Linear')!;
const grant = { refreshToken: 'old-fixture-refresh-grant', clientId: 'fixture-client' };
const vault = () => {
  const records = new Map<string, string>();
  return { records, has: (id: string) => records.has(id), isMemoryOnly: () => false, async get(id: string) { return records.get(id); }, async set(id: string, value: string) { records.set(id, value); }, async clear(id: string) { records.delete(id); } };
};

it('refuses fallback storage and isolates grants from provider reads', async () => {
  const store = vault();
  expect(await rememberGrant(c, grant, { ...store, isMemoryOnly: () => true })).toBe(false);
  expect(store.records.size).toBe(0);
  expect(await rememberGrant(c, grant, store)).toBe(true);
  expect(await providerSecrets(store.get)(connectorVaultId(c))).toBeUndefined();
});

it.each(['rotate', 'wrong endpoint', 'broader scope', 'removed while restoring'] as const)('handles SDK refresh: %s', async scenario => {
  const store = vault();
  await rememberGrant(c, grant, store);
  const issuer = new URL(c.url).origin;
  const post = vi.fn();
  const oauth = createNativeMcpOAuth({ resource: c.url, issuer, scopes: ['read'], openExternal: async () => { throw new Error('unexpected browser'); }, fetch: async (url, init) => {
    if (String(url) === c.source) return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/${scenario === 'wrong endpoint' ? 'other' : 'token'}`, response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'] });
    post(String(url));
    if (scenario === 'removed while restoring') await forgetInactive([], store);
    expect(String(init?.body)).toContain(grant.refreshToken);
    return Response.json({ access_token: 'access-canary', token_type: 'Bearer', expires_in: 300, scope: scenario === 'broader scope' ? 'read write' : 'read', refresh_token: 'rotated-fixture-refresh-grant' });
  } });
  const restored = restoreGrant(c, oauth, store, new AbortController().signal);
  if (scenario === 'rotate') {
    const auth = await restored;
    expect(auth.credentialSnapshot()?.token.access_token).toBe('access-canary');
    expect(post).toHaveBeenCalledWith(`${issuer}/token`);
    const record = await store.get(connectorVaultId(c));
    expect(record).toContain('rotated-fixture-refresh-grant');
    expect(record).not.toContain('access-canary');
    auth.clear();
    expect(auth.credentialSnapshot()).toBeUndefined();
  } else {
    await expect(restored).rejects.toThrow();
    if (scenario === 'wrong endpoint') expect(post).not.toHaveBeenCalled();
    if (scenario === 'removed while restoring') expect(store.records.size).toBe(0);
  }
});
