import { z } from 'zod';
import { connectServer, type ConnectedMcpServer } from '../mcp/client';
import type { ResolvedServer } from '../mcp/effective';

const request = z.object({
  name: z.string(), toolCallId: z.string(), method: z.enum(['tools', 'call']),
  tool: z.string().optional(), arguments: z.record(z.string(), z.unknown()).optional()
});

/** Bind names only. Process paths, resolved headers and loopback endpoints never cross into WSL. */
export class FreehandMcp {
  private readonly servers = new Map<string, ResolvedServer>();
  private readonly clients = new Map<string, Promise<ConnectedMcpServer>>();
  private active?: { id: string; controller: AbortController };
  private closed = false;

  constructor(private readonly cwd: string, servers: ResolvedServer[]) {
    for (const server of servers) {
      const { id, transport } = server.def;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) || this.servers.has(id)) throw new Error('Invalid or duplicate FreeHand MCP name.');
      if (transport === 'sse' || server.missing.length) throw new Error(`FreeHand cannot connect ${id}. Check missing settings and use stdio or Streamable HTTP.`);
      this.servers.set(id, server);
    }
  }

  bindings() {
    // The pinned bridge replaces each broker slot before accepting a prompt. A bare
    // client running this placeholder can only fail, never launch a host command.
    return [...this.servers.keys()].map(name => ({ name, command: '/usr/bin/false', args: [], env: [] }));
  }

  authorize(id: string) {
    this.cancel();
    this.active = { id, controller: new AbortController() };
  }

  cancel(id?: string) {
    if (id && this.active?.id !== id) return;
    this.active?.controller.abort();
    this.active = undefined;
  }

  async handle(input: unknown) {
    const parsed = request.safeParse(input);
    const grant = this.active;
    if (!parsed.success || !grant || this.closed || parsed.data.toolCallId !== grant.id) return { ok: false };
    const { name, method, tool, arguments: args } = parsed.data;
    const server = this.servers.get(name);
    if (!server) return { ok: false };
    try {
      let connection = this.clients.get(name);
      if (!connection) {
        connection = connectServer(server.def, { cwd: this.cwd }).catch(error => {
          this.clients.delete(name);
          throw error;
        });
        this.clients.set(name, connection);
      }
      const client = await connection;
      if (this.active !== grant) return { ok: false };
      if (method === 'tools') return { ok: true, result: client.tools };
      if (!tool || !args || !client.tools.some(t => t.name === tool)) return { ok: false };
      const call = await client.call(tool, args, { signal: grant.controller.signal });
      if (this.active !== grant) return { ok: false };
      return { ok: true, result: {
        content: [{ type: 'text', text: call.output }, ...call.images.map(image => ({ type: 'image', ...image }))],
        structuredContent: call.structured, isError: call.isError
      } };
    } catch {
      // Server errors can include command lines or credentials.
      return { ok: false };
    }
  }

  async close() {
    this.closed = true;
    this.cancel();
    await Promise.allSettled([...this.clients.values()].map(async client => (await client).close()));
    this.clients.clear();
    this.servers.clear();
  }
}
