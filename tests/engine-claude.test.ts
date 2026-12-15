import { beforeEach, expect, it, vi } from 'vitest';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../src/main/util/async';
import { ClaudeChat } from '../src/engine-worker/claude-chat';
import type { SessionEvent } from '../src/shared/types';

const mocks = vi.hoisted(() => ({ query: vi.fn(), probe: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query }));
vi.mock('../src/engine-worker/doctor', () => ({ probeRoutes: mocks.probe }));
const valid = { apiProvider: 'firstParty', subscriptionType: 'pro', apiKeySource: 'none' };
const close = vi.fn();
let events: SessionEvent[];
let messages: AsyncQueue<unknown>;
let prompt: AsyncIterator<SDKUserMessage>;
let options: Options;
const accountInfo = vi.fn();
function chat() {
  return new ClaudeChat({ binary: process.execPath, cwd: process.cwd(), profile: process.cwd(), model: 'fixture', emit: event => events.push(event) });
}
beforeEach(() => {
  vi.clearAllMocks();
  events = [];
  messages = new AsyncQueue();
  mocks.probe.mockResolvedValue([{status:'route_verified',auth:'subscription'}]);
  accountInfo.mockResolvedValue(valid);
  mocks.query.mockImplementation((args: {prompt: AsyncIterable<SDKUserMessage>; options: Options}) => {
    prompt = args.prompt[Symbol.asyncIterator]();
    options = args.options;
    // Iterator cleanup and SDK Query.close are separate operations.
    return { [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](), accountInfo, close, interrupt: vi.fn() };
  });
});

it.each([{apiProvider:'firstParty',subscriptionType:'pro'}, {...valid, apiProvider:'bedrock'}, {...valid,apiKeySource:'user'}, {...valid,subscriptionType:''}, {}])('refuses unproven launch provenance before input: %j',async account => {
  accountInfo.mockResolvedValue(account);
  const adapter = chat();
  await expect(adapter.start()).rejects.toThrow();
  expect(close).toHaveBeenCalled();
  expect((await prompt.next()).done).toBe(true);
});

it.each([
  {type:'system',subtype:'init',session_id:'same',tools:['Bash'],mcp_servers:[],apiKeySource:'none'},
  {type:'system',subtype:'init',session_id:'same',tools:[],mcp_servers:[{name:'fixture'}],apiKeySource:'none'},
  {type:'assistant',message:{content:[{type:'tool_use',name:'fixture'}]}},
])('stops on unexpected tool capabilities without recording success: %j',async frame => {
  const adapter = chat();
  await adapter.start();
  await adapter.send({text:'fixture'});
  messages.push(frame);
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(events).toContainEqual({type:'status',status:'error'});
  expect(events.some(event => event.type === 'item.upsert')).toBe(false);
  await expect(adapter.send({text:'next'})).rejects.toThrow();
});

it('rejects an ambient custom endpoint before login or launch',async () => {
  vi.stubEnv('ANTHROPIC_BASE_URL','https://fixture.invalid');
  try {
    await expect(chat().start()).rejects.toThrow();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it('never launches the SDK for an API-key login',async () => {
  mocks.probe.mockResolvedValue([{status:'route_mismatch',auth:'api_key'}]);
  await expect(chat().start()).rejects.toThrow();
  expect(mocks.query).not.toHaveBeenCalled();
});

it('keeps one restricted query for two turns and waits for terminal results',async () => {
  const adapter = chat();
  await adapter.start();
  expect(options).toMatchObject({ tools:[], strictMcpConfig:true,mcpServers:{},settingSources:[],plugins:[],persistSession:false,settings:{disableAllHooks:true,disableBundledSkills:true,disableSkillShellExecution:true,fastMode:false} });
  expect(options.env?.CLAUDE_CONFIG_DIR).toBe(process.cwd());
  for (const text of ['first','follow-up']) {
    await adapter.send({text});
    expect((await prompt.next()).value.message.content).toEqual([{type:'text',text}]);
    expect(adapter.busy).toBe(true);
    messages.push({type:'system',subtype:'init',session_id:'same',tools:[],mcp_servers:[],apiKeySource:'none'});
    messages.push({type:'result',subtype:'success',session_id:'same',is_error:false,result:`reply ${text}`});
    await vi.waitFor(() => expect(adapter.busy).toBe(false));
  }
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(events.filter(e=>e.type==='item.upsert' && e.item.kind==='turn' && e.item.status==='completed')).toHaveLength(2);
  await adapter.dispose();
});

it('does not release slash commands or a follow-up after a route change',async () => {
  const adapter = chat();
  await adapter.start();
  await expect(adapter.send({text:'  /run'})).rejects.toThrow();
  accountInfo.mockResolvedValue({...valid,apiProvider:'gateway'});
  await expect(adapter.send({text:'private'})).rejects.toThrow();
  await adapter.dispose();
  expect((await prompt.next()).done).toBe(true);
});
