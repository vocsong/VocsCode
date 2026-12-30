/** Offline ACP peer for bot jobs. Record only the worktree and prompt, never launch arguments. */
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 99.0.0'); process.exit(0); }
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
let cwd, tools, mode, permission;
async function checkIsolation(sessionId) {
  for (const kind of ['edit', 'execute']) {
    const decision = await new Promise((resolve) => {
      permission = resolve;
      send({ id: `probe-${kind}`, method: 'session/request_permission', params: {
        sessionId, toolCall: { toolCallId: kind, kind, title: 'Offline permission probe' },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]
      } });
    });
    if (decision?.outcome?.optionId !== 'no') throw new Error('Expected a rejected ' + kind);
  }
}
async function delegate(server, sessionId) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'offline-agy', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
      env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) }));
    const { tools } = await client.listTools();
    for (const [name, args] of Object.entries({
      list_jobs: {}, project_status: { project: 'desktop' },
      start_job: { project: 'desktop', title: 'Review notes', brief: 'Review notes offline.' }
    })) {
      if (!tools.some(tool => tool.name === name)) throw new Error(`Missing ${name}`);
      const decision = await new Promise(resolve => {
        permission = resolve;
        send({ id: `probe-${name}`, method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: name, kind: 'execute', title: `MCP Tool ${name}`,
            rawInput: { ServerName: server.name, ToolName: name, Arguments: args } },
          options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]
        } });
      });
      if (decision?.outcome?.optionId !== 'once') throw new Error(`Denied ${name}`);
      if ((await client.callTool({ name, arguments: args })).isError) throw new Error(`${name} failed`);
    }
  } finally { await client.close(); }
}
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method && String(id).startsWith('probe-')) return permission(result);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize': reply({ protocolVersion: params.protocolVersion, agentCapabilities: {} }); break;
    case 'session/list': reply({ sessions: [] }); break;
    case 'session/new':
      cwd = params.cwd;
      tools = params.mcpServers.find((server) => server.name === 'vocs-bots');
      reply({ sessionId: 'bot-' + process.pid, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } });
      break;
    case 'session/set_mode': mode = params.modeId; reply({}); break;
    case 'session/prompt':
      appendFileSync(process.env.BOT_AGY_LOG, JSON.stringify({ cwd, mode, prompt: params.prompt }) + '\n');
      if (tools && mode === 'plan') {
        await checkIsolation(params.sessionId);
        await delegate(tools, params.sessionId);
      }
      send({ method: 'session/update', params: {
        sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Antigravity checked the notes.' } }
      } });
      reply({ stopReason: 'end_turn' });
      break;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
