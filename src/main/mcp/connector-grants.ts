import { z } from 'zod';
import { connectors, recipeFor, type Connector } from '../../shared/connectors';
import type { McpServerDef } from '../../shared/mcp-types';
import type { VocsAccountVault } from '../vocs-account-config';
import { REFRESH_TOKEN, type NativeMcpOAuth, type NativeRefreshGrant } from './oauth';

export const connectorVaultId = (c: Connector) => `connector-grant:${c.id}`;
export const connectorVaultIds = connectors.filter(c => c.tokenEndpoint).map(connectorVaultId);
const record = z.object({ resource: z.string(), scope: z.string(), endpoint: z.string(), clientId: z.string().regex(/^[\x21-\x7e]{1,256}$/), refreshToken: z.string().regex(REFRESH_TOKEN) }).strict();

export async function rememberGrant(c: Connector, grant: NativeRefreshGrant, vault: VocsAccountVault) {
  const id = connectorVaultId(c);
  if (!c.tokenEndpoint || !c.scope || vault.isMemoryOnly?.(id) !== false) return false;
  const value = record.parse({ resource: c.url, scope: c.scope, endpoint: c.tokenEndpoint, clientId: grant.clientId, refreshToken: grant.refreshToken });
  await vault.set(id, JSON.stringify(value));
  return !vault.isMemoryOnly(id);
}

/** Never refresh on startup or at a harness's request. A local desktop confirmation is required. */
export async function restoreGrant(c: Connector, oauth: NativeMcpOAuth, vault: VocsAccountVault, signal: AbortSignal) {
  const id = connectorVaultId(c);
  const unavailable = () => new Error('Reconnect in the browser');
  if (!c.scope || !c.tokenEndpoint || oauth.resource !== c.url || vault.isMemoryOnly?.(id) !== false) throw unavailable();
  const original = await vault.get(id);
  const saved = record.parse(JSON.parse(original ?? 'null'));
  if (saved.resource !== c.url || saved.scope !== c.scope || saved.endpoint !== c.tokenEndpoint) throw unavailable();
  const { discoverAuthorizationServerMetadata, refreshAuthorization } = await import('@modelcontextprotocol/sdk/client/auth.js');
  const issuer = new URL(c.url).origin;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: (url, init) => {
    if (String(url) !== c.source) throw unavailable();
    return oauth.fetch(url, { ...init, signal: timeout });
  } });
  if (!metadata || new URL(metadata.issuer).href !== `${issuer}/` || metadata.token_endpoint !== c.tokenEndpoint || !metadata.token_endpoint_auth_methods_supported?.includes('none')) throw unavailable();
  const tokens = await refreshAuthorization(issuer, { metadata, resource: new URL(c.url), clientInformation: { client_id: saved.clientId }, refreshToken: saved.refreshToken,
    fetchFn: (url, init) => {
      if (String(url) !== c.tokenEndpoint || init?.method !== 'POST') throw unavailable();
      return oauth.fetch(url, { ...init, signal: timeout });
    } });
  timeout.throwIfAborted();
  const expiresAt = Date.now() + Number(tokens.expires_in) * 1000;
  if (!tokens.access_token || tokens.token_type.toLowerCase() !== 'bearer' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || tokens.scope?.split(' ').some(s => s !== c.scope)) throw unavailable();
  // A disable/removal while the issuer was replying must not recreate a forgotten grant.
  if (await vault.get(id) !== original) throw unavailable();
  timeout.throwIfAborted();
  if (!tokens.refresh_token || !await rememberGrant(c, { clientId: saved.clientId, refreshToken: tokens.refresh_token }, vault)) throw unavailable();
  let token: string | undefined = tokens.access_token;
  return { resource: c.url, fetch: oauth.fetch,
    credentialSnapshot: () => token && Date.now() < expiresAt ? { token: { access_token: token, token_type: 'Bearer' }, expiresAt } : undefined,
    clear() { token = undefined; oauth.clear(); } };
}

/** Called on settings changes and startup. Do not keep disabled or orphaned grants. */
export async function forgetInactive(defs: McpServerDef[], vault: VocsAccountVault & { has(id: string): boolean }) {
  const enabled = new Set(defs.filter(d => !d.disabled).map(recipeFor));
  for (const c of connectors) {
    if (c.tokenEndpoint && !enabled.has(c) && vault.has(connectorVaultId(c))) await vault.clear(connectorVaultId(c));
  }
}
