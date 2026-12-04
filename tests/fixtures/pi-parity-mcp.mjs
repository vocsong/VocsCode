/** Local stdio MCP fixture. Only tools/call writes the ledger, not startup or discovery. */
import { appendFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const ledger = process.argv[2];
if (!ledger) throw new Error('A temporary call ledger path is required');
const server = new McpServer({ name: 'pi-parity', version: '1.0.0' });
server.registerTool('echo', {
  description: 'Echo a fixture value and record the call',
  inputSchema: { text: z.string() },
}, async ({ text }) => {
  await appendFile(ledger, `${JSON.stringify({ text })}\n`);
  return { content: [{ type: 'text', text: `echo:${text}:VOCS_PI_STDIO` }] };
});
const resourceLedger = process.argv[3];
if (resourceLedger) {
  server.registerResource('fixture', 'fixture://resource', {}, async (uri) => {
    await appendFile(resourceLedger, 'read\n');
    return { contents: [{ uri: uri.href, text: 'native MCP fixture resource' }] };
  });
}
await server.connect(new StdioServerTransport());
