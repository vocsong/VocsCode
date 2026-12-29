/** Offline ACP peer for bot jobs. Record only the worktree and prompt, never launch arguments. */
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 99.0.0'); process.exit(0); }
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
let cwd;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize': reply({ protocolVersion: params.protocolVersion, agentCapabilities: {} }); break;
    case 'session/list': reply({ sessions: [] }); break;
    case 'session/new':
      cwd = params.cwd;
      reply({ sessionId: 'bot-' + process.pid, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } });
      break;
    case 'session/set_mode': reply({}); break;
    case 'session/prompt':
      appendFileSync(process.env.BOT_AGY_LOG, JSON.stringify({ cwd, prompt: params.prompt }) + '\n');
      send({ method: 'session/update', params: {
        sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Antigravity checked the notes.' } }
      } });
      reply({ stopReason: 'end_turn' });
      break;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
