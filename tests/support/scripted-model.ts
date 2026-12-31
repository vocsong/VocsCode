/**
 * A loopback model server for suites that run real agent processes: Claude Code reaches it over the
 * Anthropic Messages API and Pi over OpenAI chat completions. The test decides every answer, so a
 * tool call goes through the real harness, its permission gate and its MCP connection.
 */
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';

export interface ModelTurn {
  /** What this turn answers: the newest message that is not a tool result, app-written parts included. */
  prompt: string;
  /** How many answers the model has already given in this turn. */
  step: number;
  /** What the calls of the previous step returned. */
  results: string[];
  /** The tools on offer, by short name (`start_job`, `Bash`). */
  tools: string[];
  system: string;
  body: Record<string, any>;
}

export interface ModelAnswer {
  text?: string;
  calls?: { tool: string; args: object }[];
  /** How large the request was, as the model counts it. Claude Code only. */
  inputTokens?: number;
}

export interface ScriptedModel {
  url: string;
  turns: ModelTurn[];
  close(): Promise<void>;
}

const plain = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part) => part?.type === 'text' ? part.text : part?.type === 'tool_result' ? plain(part.content) : '').filter(Boolean).join('\n') : '';
const short = (name: string): string => name.split('__').at(-1)!;

function read(body: Record<string, any>, anthropic: boolean): { turn: ModelTurn; full: Map<string, string> } {
  const messages = (body.messages ?? []) as { role: string; content: unknown }[];
  const isResult = (message: { role: string; content: unknown }) => message.role === 'tool'
    || Array.isArray(message.content) && message.content.some((part) => part?.type === 'tool_result');
  const from = messages.findLastIndex((message) => message.role === 'user' && !isResult(message));
  const after = messages.slice(from + 1);
  const results = after.slice(after.findLastIndex((message) => message.role === 'assistant') + 1).filter(isResult)
    .flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part?.type === 'tool_result' || part?.type === 'text').map((part) => plain([part])) : [plain(message.content)]);
  const full = new Map(((body.tools ?? []) as { name?: string; function?: { name: string } }[]).map((tool) => [short(tool.name ?? tool.function!.name), tool.name ?? tool.function!.name]));
  return {
    full,
    turn: {
      prompt: plain(messages[from]?.content), step: after.filter((message) => message.role === 'assistant').length, results, tools: [...full.keys()],
      system: anthropic ? plain(body.system) : plain(messages.find((message) => message.role === 'system' || message.role === 'developer')?.content), body
    }
  };
}

let ids = 0;

function sendAnthropic(res: ServerResponse, model: string, answer: ModelAnswer, full: Map<string, string>, stream: boolean): void {
  const content = [
    ...(answer.text ? [{ type: 'text', text: answer.text }] : []),
    ...(answer.calls ?? []).map((call) => ({ type: 'tool_use', id: `toolu_${++ids}`, name: full.get(call.tool) ?? call.tool, input: call.args }))
  ];
  const stop = answer.calls?.length ? 'tool_use' : 'end_turn';
  const message = { id: `msg_${++ids}`, type: 'message', role: 'assistant', model, stop_sequence: null, usage: { input_tokens: answer.inputTokens ?? 1200, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content, stop_reason: stop }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null } });
  content.forEach((block, index) => {
    if ('text' in block) {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    } else {
      send('content_block_start', { index, content_block: { ...block, input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify((block as { input: object }).input) } });
    }
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 60 } });
  send('message_stop', {});
  res.end();
}

function sendOpenAi(res: ServerResponse, model: string, answer: ModelAnswer, full: Map<string, string>, stream: boolean): void {
  const tool_calls = (answer.calls ?? []).map((call, index) => ({ index, id: `call_${++ids}`, type: 'function', function: { name: full.get(call.tool) ?? call.tool, arguments: JSON.stringify(call.args) } }));
  const finish = tool_calls.length ? 'tool_calls' : 'stop';
  const message = { role: 'assistant', content: answer.text ?? null, ...(tool_calls.length ? { tool_calls } : {}) };
  const base = { id: `chat_${++ids}`, model };
  const usage = { prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260 };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: object, finish_reason: string | null, extra: object = {}) =>
    res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
  chunk(message, null);
  chunk({}, finish, { usage });
  res.end('data: [DONE]\n\n');
}

export async function scriptedModel(answer: (turn: ModelTurn) => ModelAnswer | Promise<ModelAnswer>): Promise<ScriptedModel> {
  const turns: ModelTurn[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (chunk: string) => { raw += chunk; }).on('end', () => {
      const route = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const anthropic = route.endsWith('/v1/messages');
      if (req.method === 'POST' && route.endsWith('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1200}');
        return;
      }
      if (req.method !== 'POST' || (!anthropic && !route.endsWith('/chat/completions'))) { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw) as Record<string, any>;
      const { turn, full } = read(body, anthropic);
      turns.push(turn);
      void Promise.resolve(answer(turn)).then((said) => (anthropic ? sendAnthropic : sendOpenAi)(res, body.model, said, full, body.stream === true), (error: Error) => {
        // A 4xx is final for both clients, so a mistake in the script fails the turn at once.
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: error.message } }));
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The scripted model did not bind a port');
  return {
    url: `http://127.0.0.1:${address.port}`, turns,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}
