import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

interface Endpoint { url: string; token: string }

/** A string is sent back as the JSON reply; true acknowledges without one; false refuses. */
type Answer = boolean | string;

/**
 * One loopback endpoint per session runtime, for an app-owned stdio tool server to call home. Each
 * has its own port and capability, dies with its runtime, and answers only its own handler.
 */
export class SessionEndpoints {
  private readonly sessions = new Map<string, { endpoint: Promise<Endpoint | null>; close: () => void }>();

  constructor(private readonly limits: { bytes: number; answerMs: number } = { bytes: 16_384, answerMs: 5000 }) {}

  open(id: string, current: () => boolean, handle: (input: unknown, connected: () => boolean) => Answer | Promise<Answer>): Promise<Endpoint | null> {
    if (!current()) return Promise.resolve(null);
    const existing = this.sessions.get(id);
    if (existing) return existing.endpoint;
    const { bytes, answerMs } = this.limits;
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
          if (size > bytes) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        // A slow answer can outlive the request the bridge is still waiting on.
        const deadline = performance.now() + answerMs;
        const connected = () => !res.destroyed && performance.now() < deadline;
        const answer = !revoked && current() && await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')), connected);
        if (typeof answer === 'string') res.writeHead(200, { 'content-type': 'application/json' }).end(answer);
        else res.writeHead(answer ? 204 : 400).end();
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
