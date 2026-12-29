import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { definition, recipeFor, type Connector } from '../../shared/connectors';
import type { McpServerDef } from '../../shared/mcp-types';
import type { NativeMcpOAuth } from './oauth';

/** One local capability per explicit sign-in. Never give a provider credential to a harness. */
export async function connectorAccess(c: Connector, oauth: Pick<NativeMcpOAuth, 'resource' | 'credentialSnapshot' | 'fetch' | 'clear'>) {
  if (oauth.resource !== new URL(c.url).href) throw new Error('Connector resource mismatch');
  const bearer = randomBytes(32).toString('hex');
  let host = '';
  const valid = () => (oauth.credentialSnapshot()?.expiresAt ?? 0) > Date.now();
  const server = createServer({ requestTimeout: 30_000 }, async (req, res) => {
    try {
      if (req.headers.host !== host || req.headers.origin || req.url !== '/mcp' || req.headers.authorization !== `Bearer ${bearer}` || !valid()) {
        res.writeHead(403).end(); return;
      }
      if (req.method !== 'POST' && req.method !== 'DELETE') { res.writeHead(405).end(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const credential = oauth.credentialSnapshot();
      if (!credential || !valid()) { res.writeHead(403).end(); return; }
      const headers = new Headers({ Authorization: `Bearer ${credential.token.access_token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' });
      for (const key of ['mcp-session-id', 'mcp-protocol-version']) {
        const value = req.headers[key];
        if (typeof value === 'string') headers.set(key, value);
      }
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      const upstream = await oauth.fetch(c.url, { method: req.method, headers, body: size ? Buffer.concat(chunks) : undefined, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]) });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if (upstream.status === 401) oauth.clear();
        res.writeHead(upstream.status === 401 ? 403 : upstream.status).end(); return;
      }
      for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
        const value = upstream.headers.get(key);
        if (value) res.setHeader(key, value);
      }
      res.writeHead(upstream.status);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No connector address');
  host = `127.0.0.1:${address.port}`;
  const def: McpServerDef = { ...definition(c), url: `http://${host}/mcp`, headers: { Authorization: `Bearer ${bearer}` } };
  return { def, valid, close() { oauth.clear(); server.close(); server.closeAllConnections(); } };
}

export const activeConnectors = new Map<string, Awaited<ReturnType<typeof connectorAccess>>>();

export function reconcileConnectors(defs: McpServerDef[]) {
  for (const [id, access] of activeConnectors) {
    if (access.valid() && defs.some(d => !d.disabled && recipeFor(d)?.id === id)) continue;
    activeConnectors.delete(id);
    access.close();
  }
}
