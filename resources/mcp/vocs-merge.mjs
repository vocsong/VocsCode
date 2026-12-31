/** Standalone stdio MCP bridge. Its session capability can only post a suggestion. */
import { createInterface } from 'node:readline';

const tool = {
  name: 'request_pr_merge',
  description: 'Leave a GitHub merge request in this transcript when only the human merge remains. Returns immediately. Never merges, approves, or waits for a click.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['url', 'head', 'base', 'summary', 'reason'],
    properties: {
      url: { type: 'string', description: 'Canonical https://github.com/owner/repo/pull/number URL.' },
      head: { type: 'string', pattern: '^[a-f0-9]{40}$', description: 'Full reviewed head commit.' },
      base: { type: 'string', maxLength: 255, description: 'Reviewed destination branch.' },
      summary: { type: 'string', maxLength: 1000, description: 'One line summarizing the change and verification.' },
      reason: { type: 'string', maxLength: 1000, description: 'One line explaining why a human must merge.' },
      method: { type: 'string', enum: ['SQUASH', 'MERGE'], description: 'Optional preferred merge method. Defaults to squash when available, otherwise a merge commit.' }
    }
  }
};

async function call(args) {
  const url = process.env.VOCS_MERGE_URL;
  const token = process.env.VOCS_MERGE_TOKEN;
  if (token && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(args) }).catch(() => null);
    if (!response) return { isError: true, content: [{ type: 'text', text: 'Could not confirm delivery. Check the transcript before retrying. No merge performed.' }] };
    if (response.status === 204) return { content: [{ type: 'text', text: 'Posted for the user. Not merged. Do not wait, retry or merge it yourself.' }] };
  }
  return { isError: true, content: [{ type: 'text', text: 'Could not post the request. Check the session and request details. No merge performed.' }] };
}

for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if ((msg?.id ?? null) === null) continue;
  const reply = { jsonrpc: '2.0', id: msg.id };
  if (msg.method === 'initialize') reply.result = { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vocs-merge', version: '1.0.0' } };
  else if (msg.method === 'ping') reply.result = {};
  else if (msg.method === 'tools/list') reply.result = { tools: [tool] };
  else if (msg.method === 'tools/call' && msg.params?.name === tool.name) reply.result = await call(msg.params.arguments);
  else reply.error = { code: -32601, message: 'Unsupported method' };
  process.stdout.write(JSON.stringify(reply) + '\n');
}
