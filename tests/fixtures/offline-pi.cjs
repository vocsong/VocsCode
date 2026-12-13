// A test-only Pi RPC peer for catalog, desktop lifecycle and prompt delivery assertions.
const { models, port } = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
if (process.argv.includes('--version')) {
  process.stdout.write('0.80.0\n');
  process.exit(0);
}
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
const model = models[0];
const input = require('node:readline').createInterface({ input: process.stdin });
const tools = new Map();
const hooks = new Map();
const selections = new Map();
const ctx = { cwd: process.cwd(), ui: {
  notify: message => emit({ type: 'extension_ui_request', method: 'notify', message }),
  select: (title, options) => new Promise(resolve => {
    const id = require('node:crypto').randomUUID();
    selections.set(id, resolve);
    emit({ type: 'extension_ui_request', method: 'select', id, title, options });
  })
} };
async function fire(type, event) {
  for (const hook of hooks.get(type) ?? []) {
    const result = await hook({ type, ...event }, ctx);
    if (result?.block) throw Error(result.reason);
  }
}
async function memoryExtensions() {
  const load = require('jiti').createJiti(__filename);
  const api = {
    registerTool: tool => tools.set(tool.name, tool),
    on: (event, handler) => hooks.set(event, [...(hooks.get(event) ?? []), handler])
  };
  await load('../../resources/pi/vocs-code-mcp.ts').default(api);
  load('../../resources/pi/vocs-code-approvals.ts').default(api);
  await fire('session_start');
}
input.on('close', async () => { await fire('session_shutdown'); process.exit(0); });
input.on('line', async line => {
  const { id, type, message, value } = JSON.parse(line);
  if (type === 'extension_ui_response') {
    selections.get(id)?.(value);
    selections.delete(id);
    return;
  }
  if (type === 'get_state') {
    const memory = port && model.provider === 'ollama';
    if (memory) await memoryExtensions();
    for (const capability of memory ? ['tools', 'subagents'] : ['approvals', 'tools', 'subagents']) {
      emit({ type: 'extension_ui_request', method: 'notify', message: 'VCODE_PI_READY::' + JSON.stringify({
        version: 1, nonce: process.env.VOCS_CODE_PI_NONCE, capability
      }) });
    }
  }
  const data = { get_state: { model }, get_available_models: { models }, get_commands: { commands: [] }, get_session_stats: { cost: 0 } }[type];
  emit({ id, type: 'response', command: type, success: true, data: data ?? {} });
  if (type !== 'prompt') return;
  emit({ type: 'agent_start' });
  const assistant = { role: 'assistant', provider: model.provider, model: model.id };
  const messages = [{ role: 'user', content: message }];
  let text = '';
  for (let step = 0; port && step < 2; step++) {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.id, stream: true, messages, tools: [...tools.keys()].map(name => ({ function: { name } })) })
    });
    if (!response.ok) throw Error(`Fixture failed: ${response.status}`);
    const calls = [];
    for (const row of (await response.text()).split('\n')) {
      if (!row.startsWith('data: {')) continue;
      const delta = JSON.parse(row.slice(6)).choices[0].delta;
      text += delta.content ?? '';
      calls.push(...(delta.tool_calls ?? []));
    }
    if (!calls.length) break;
    for (const { id: toolCallId, function: fn } of calls) {
      const tool = tools.get(fn.name);
      if (!tool || !fn.name.startsWith('mcp__vocs_memory__')) throw Error('Unexpected fixture tool');
      const args = JSON.parse(fn.arguments);
      const details = { toolCallId, toolName: fn.name };
      await fire('tool_call', { ...details, input: args });
      emit({ type: 'tool_execution_start', ...details, args });
      const result = await tool.execute(toolCallId, args);
      emit({ type: 'tool_execution_end', ...details, result, isError: false });
      messages.push({ role: 'tool', tool_call_id: toolCallId, content: result.content.map(c => c.text).join('\n') });
    }
  }
  emit({ type: 'message_start', message: assistant });
  emit({ type: 'message_end', message: { ...assistant, content: [{ type: 'text', text }], stopReason: port ? 'stop' : 'error', errorMessage: port ? undefined : 'Offline catalog only' } });
  emit({ type: 'agent_end' });
  emit({ type: 'agent_settled' });
});
