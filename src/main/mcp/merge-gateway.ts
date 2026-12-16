import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

interface Endpoint { url: string; token: string }

/** The only operation a runtime can request is posting a suggestion in its own transcript.
 * No GitHub credentials, GitHub reads/writes or approval resolvers live on this transport. */
export class MergeGateway {
  private readonly sessions = new Map<string, { endpoint: Promise<Endpoint | null>; close: () => void }>();

  open(id: string, current: () => boolean, post: (input: unknown, connected: () => boolean) => boolean | Promise<boolean>): Promise<Endpoint | null> {
    if (!current()) return Promise.resolve(null);
    const existing = this.sessions.get(id);
    if (existing) return existing.endpoint;
    const token = randomBytes(32).toString('hex');
    let revoked = false;
    const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
      res.setHeader('Connection', 'close');
      if (req.method !== 'POST' || req.url !== '/' || req.headers.origin !== undefined || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403).end();
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16_384) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        // A cold transcript lookup can outlive the bridge's five-second request.
        const deadline = performance.now() + 5000;
        const connected = () => !res.destroyed && performance.now() < deadline;
        const accepted = !revoked && current() && await post(JSON.parse(Buffer.concat(chunks).toString('utf8')), connected);
        res.writeHead(accepted ? 204 : 400).end();
      } catch { res.writeHead(400).end(); }
    });
    const close = () => { revoked = true; server.close(); server.closeAllConnections(); };
    const endpoint = new Promise<Endpoint | null>(resolve => {
      server.once('close', () => resolve(null));
      server.on('error', () => { close(); resolve(null); });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (revoked || !current() || !addr || typeof addr === 'string') { close(); resolve(null); return; }
        resolve({ url: `http://127.0.0.1:${addr.port}/`, token });
      });
      server.unref();
    });
    this.sessions.set(id, { endpoint, close });
    return endpoint;
  }

  revoke(id: string): void {
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
  }
}
