/**
 * Offline tests for the Vocs Code subagents extension, driven with a scripted child session.
 *
 * These are execution-level tests for the security-critical path: a child tool call is decided by
 * the shared gate, asks through the parent's UI, and a denial blocks execution. They also pin the
 * run-record writes, the live event protocol the desktop app parses, and the lifecycle rules
 * (caps, stop, shutdown).
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVocsCodeSubagents, type SubagentDeps } from '../resources/pi/vocs-code-subagents';
import { GRANT_EVENT, PLAN_REASON } from '../resources/pi/subagent-gate';
import { parseRunFile } from '../src/shared/subagents';
import { deferred } from '../src/main/util/async';
import { memoryServerDef, vocsMemoryBaseDef } from '../src/main/mcp/memory';
import { annotatedTools, stubPiMcpBridge, type StubbedBridge } from './support/pi-mcp-stub';
import { createTempDirs } from './support/temp-dir';

const tempDir = createTempDirs('vocs-subagent-ext-');
const envKeys = ['VOCS_CODE_MODE_FILE', 'VOCS_CODE_PERMISSION_MODE', 'VOCS_CODE_SUBAGENT_DIR', 'VOCS_CODE_SUBAGENT_COMPLETION_MS', 'VOCS_CODE_PI_NONCE', 'VOCS_CODE_PROJECT_ROOT', 'PI_CODING_AGENT_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of envKeys) savedEnv[key] = process.env[key];
  // This suite runs the extension in-process, and a developer's shell inherits the pi session's own
  // Vocs Code variables. Left alone, a fake run would be written into the live session's run
  // directory and show up in the Subagents panel as real work. Only the test that asserts persistence
  // sets Vocs Code's variables, and it sets them to a temp directory.
  for (const key of ['VOCS_CODE_SUBAGENT_DIR', 'VOCS_CODE_PROJECT_ROOT', 'VOCS_CODE_MODE_FILE'] as const) delete process.env[key];
});
afterEach(() => {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** Once every step that waits for no timer, file or test has been taken. Nothing here has any files to wait for. */
const stepsDone = () => new Promise<void>((resolve) => { setImmediate(resolve); });
/** A run that is over, or a message to the parent that goes out a moment later. */
const announces = ({ kind }: Record<string, unknown>) => kind === 'end' || kind === 'wakeup';

class FakeBus {
  private handlers = new Map<string, ((payload: unknown) => void)[]>();
  on(channel: string, handler: (payload: unknown) => void): void {
    this.handlers.set(channel, [...(this.handlers.get(channel) ?? []), handler]);
  }
  emit(channel: string, payload: unknown): void {
    for (const handler of this.handlers.get(channel) ?? []) handler(payload);
  }
}

interface FakeChild {
  listeners: ((event: Record<string, unknown>) => void)[];
  messages: Record<string, unknown>[];
  prompts: string[];
  steers: string[];
  aborted: boolean;
  disposed: boolean;
  readonly model: { provider?: string; id?: string };
  readonly thinkingLevel: string;
  getAvailableThinkingLevels(): string[];
  driver: ((child: FakeChild) => Promise<void>) | null;
  /** Resolves a never-finishing driver when the run is aborted, the way a real abort ends prompt(). */
  abortHook: (() => void) | null;
  subscribe(listener: (event: Record<string, unknown>) => void): () => void;
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
  emit(event: Record<string, unknown>): void;
  readonly modelRuntime: { registerProvider(id: string, config: unknown): void };
}

interface HarnessOptions {
  mode?: string;
  childDriver?: (child: FakeChild) => Promise<void>;
  select?: (title: string, options: readonly string[]) => Promise<string | undefined>;
  cwd?: string;
  childThinkingLevel?: string;
}

function harness(options: HarnessOptions = {}) {
  process.env.VOCS_CODE_PERMISSION_MODE = options.mode ?? 'ask';
  delete process.env.VOCS_CODE_MODE_FILE;
  process.env.VOCS_CODE_SUBAGENT_COMPLETION_MS = '5';
  // Point at an empty agent dir so the suite never reads the developer's own pi-subagents
  // settings (a real `maxConcurrent` there would silently change the caps under test).
  process.env.PI_CODING_AGENT_DIR = tempDir();

  const tools = new Map<string, Record<string, any>>();
  const commands = new Map<string, Record<string, any>>();
  const parentHandlers = new Map<string, ((event: Record<string, unknown>, ctx: unknown) => unknown)[]>();
  const bus = new FakeBus();
  const sent: { message: Record<string, any>; options?: Record<string, any> }[] = [];
  const notifies: string[] = [];
  const select = vi.fn(options.select ?? (async () => 'Allow once'));
  const ui = { select, notify: (message: string) => notifies.push(message) };
  const parentCtx = { ui, cwd: options.cwd ?? process.cwd(), model: { provider: 'anthropic', id: 'claude-sonnet-4-5' }, thinkingLevel: 'medium', getSystemPrompt: () => 'PARENT PROMPT', modelRegistry: { find: (provider: string, model: string) => (provider === 'ghost' ? undefined : { provider, id: model }) } };
  const pi = {
    registerTool: (definition: Record<string, any>) => tools.set(definition.name, definition),
    registerCommand: (name: string, def: Record<string, any>) => commands.set(name, def),
    on: (event: string, handler: (event: Record<string, unknown>, ctx: unknown) => unknown) => parentHandlers.set(event, [...(parentHandlers.get(event) ?? []), handler]),
    sendMessage: (message: Record<string, any>, sendOptions?: Record<string, any>) => sent.push({ message, options: sendOptions }),
    events: bus,
  };

  const children: FakeChild[] = [];
  const loaderOptions: Record<string, unknown>[] = [];
  const sessionOptions: Record<string, unknown>[] = [];

  class FakeResourceLoader {
    constructor(public readonly options: Record<string, unknown>) {
      loaderOptions.push(options);
    }
    async reload(): Promise<void> {}
  }

  const deps: SubagentDeps = {
    Type: {
      Object: (fields) => fields,
      String: (o) => o,
      Optional: (v) => v,
      Boolean: (o) => o,
    },
    DefaultResourceLoader: FakeResourceLoader as unknown as SubagentDeps['DefaultResourceLoader'],
    SessionManager: { inMemory: () => ({}) },
    createAgentSession: async (opts) => {
      sessionOptions.push(opts);
      const child: FakeChild = {
        listeners: [],
        messages: [],
        prompts: [],
        steers: [],
        aborted: false,
        disposed: false,
        model: opts.model as { provider?: string; id?: string },
        thinkingLevel: options.childThinkingLevel ?? String(opts.thinkingLevel ?? 'off'),
        getAvailableThinkingLevels: () => ['off', 'low', 'medium', 'high'],
        driver: options.childDriver ?? null,
        abortHook: null,
        subscribe(listener) {
          this.listeners.push(listener);
          return () => undefined;
        },
        async prompt(text) {
          this.prompts.push(text);
          this.emit({ type: 'message_start', message: { role: 'assistant' } });
          if (this.driver) await this.driver(this);
          this.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'DONE' }], stopReason: 'stop' });
          this.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }], stopReason: 'stop', model: this.model.id, provider: this.model.provider, usage: { input: 100, output: 20, cost: { total: 0.05 } } } });
        },
        async steer(text) {
          this.steers.push(text);
        },
        async abort() {
          this.aborted = true;
          this.abortHook?.();
        },
        dispose() {
          this.disposed = true;
        },
        emit(event) {
          for (const listener of this.listeners) listener(event);
        },
        modelRuntime: { registerProvider: () => undefined },
      };
      children.push(child);
      return { session: child as never };
    },
  };

  const fire = async (event: string, payload: Record<string, unknown> = {}, ctx: unknown = parentCtx): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of parentHandlers.get(event) ?? []) results.push(await handler(payload, ctx));
    return results;
  };

  return { pi, deps, tools, commands, bus, sent, notifies, select, parentCtx, children, loaderOptions, sessionOptions, fire };
}

/** Only this extension's own notifications, parsed. */
function eventsOf(h: { notifies: string[] }): Record<string, any>[] {
  return h.notifies.filter((n) => n.startsWith('VCODE_SUBAGENT::')).map((n) => JSON.parse(n.replace('VCODE_SUBAGENT::', '')) as Record<string, any>);
}

/** A driver that never finishes until the run is aborted, the way a real abort ends prompt(). */
const neverFinishes = (child: { abortHook: (() => void) | null }) => new Promise<void>((resolve) => {
  child.abortHook = resolve;
});

/** The tool_call handler the extension installed inside a child session. */
function childGate(loader: Record<string, unknown>): (event: Record<string, unknown>) => Promise<unknown> {
  const factories = loader.extensionFactories as ((childPi: unknown) => void)[];
  const handlers: ((event: Record<string, unknown>) => Promise<unknown>)[] = [];
  factories[0]!({
    on: (event: string, handler: (event: Record<string, unknown>) => Promise<unknown>) => {
      if (event === 'tool_call') handlers.push(handler);
    },
  });
  return handlers[0]!;
}

const subagentCall = { description: 'Find the registry', prompt: 'Where is the harness registry?', type: 'Explore' };

describe('suite hygiene', () => {
  it('never inherits the developer own Vocs Code run directory', () => {
    // The extension reads VOCS_CODE_SUBAGENT_DIR when it is constructed, so an inherited value would
    // write this suite's fake runs into the live session's Subagents panel.
    expect(process.env.VOCS_CODE_SUBAGENT_DIR).toBeUndefined();
    expect(process.env.VOCS_CODE_PROJECT_ROOT).toBeUndefined();
  });
});

describe('registration', () => {
  it('registers the three tools and points the model at them', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    expect([...h.tools.keys()]).toEqual(['subagent', 'subagent_result', 'subagent_steer']);
    const subagent = h.tools.get('subagent')!;
    expect(subagent.description).toContain('Explore');
    expect(subagent.description).toContain('Plan');
    expect(subagent.promptGuidelines.join(' ')).toContain('subagent_result');
    expect(subagent.promptGuidelines.join(' ')).toContain('The subagent tool is optional');
    expect(subagent.promptGuidelines.join(' ')).not.toMatch(/\bprefer\b|instead of (?:working|doing everything) inline|never skip delegation/i);
    expect(subagent.promptGuidelines.join(' ')).toContain('Vocs Code approval cards');
    expect(subagent.parameters.thinkingLevel.enum).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(subagent.promptGuidelines.join(' ')).toContain('exactly the requested number');
    expect(subagent.promptGuidelines.join(' ')).toContain('do not silently substitute');
    expect(subagent.promptGuidelines.join(' ')).toContain('do not change settings or switch execution modes to bypass a cap');
  });

  it('advertises project agent files after session_start and reports readiness', async () => {
    const dir = tempDir();
    process.env.PI_CODING_AGENT_DIR = path.join(dir, 'agentdir');
    await fs.mkdir(path.join(dir, 'repo', '.pi', 'agents'), { recursive: true });
    await fs.writeFile(path.join(dir, 'repo', '.pi', 'agents', 'verifier.md'), '---\nname: verifier\ndescription: Runs the verification bar\n---\nVerify things.', 'utf8');
    const h = harness({ cwd: path.join(dir, 'repo') });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.fire('session_start', { reason: 'startup' });
    await vi.waitFor(() => expect(h.tools.get('subagent')!.description).toContain('verifier'));
    expect(h.notifies.some((n) => n.includes('VCODE_PI_READY::') && n.includes('"capability":"subagents"') && n.includes('"ready":true'))).toBe(true);
  });
});

describe('foreground runs', () => {
  it('runs a child, reports usage, returns its output and writes the run record', async () => {
    const dir = tempDir();
    process.env.VOCS_CODE_SUBAGENT_DIR = path.join(dir, 'subagents');
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const result = (await h.tools.get('subagent')!.execute('call_1', subagentCall, undefined, undefined, h.parentCtx)) as { content: { text: string }[]; details: Record<string, unknown> };
    expect(result.content[0]!.text).toContain('DONE');
    expect(result.content[0]!.text).toContain('Explore completed');
    expect(result.details).toMatchObject({ agent: 'Explore', status: 'completed', turns: 1, costUsd: 0.05 });

    const events = eventsOf(h);
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(['start', 'call', 'end']));
    expect(events.find((e) => e.kind === 'call')!.call).toMatchObject({ inputTokens: 100, outputTokens: 20, costUsd: 0.05 });

    const runId = result.details.runId as string;
    const file = path.join(dir, 'subagents', `${runId}.jsonl`);
    const parsed = parseRunFile(await fs.readFile(file, 'utf8'))!;
    expect(parsed.meta).toMatchObject({ agent: 'Explore', mode: 'foreground', provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(parsed.status).toBe('completed');
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.totals).toMatchObject({ turns: 1, inputTokens: 100, costUsd: 0.05 });
  });

  it('builds the child session with the agent allowlist, no discovery, and no subagent tools', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.tools.get('subagent')!.execute('call_1', subagentCall, undefined, undefined, h.parentCtx);
    const loader = h.loaderOptions[0]!;
    expect(loader.noExtensions).toBe(true);
    expect(loader.noSkills).toBe(true);
    expect(loader.noPromptTemplates).toBe(true);
    expect((loader.systemPromptOverride as () => string)()).toBeTypeOf('string');
    expect((loader.systemPromptOverride as () => string)()).not.toContain('PARENT PROMPT'); // Explore replaces
    const opts = h.sessionOptions[0]!;
    expect(opts.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    expect(opts.excludeTools).toEqual(expect.arrayContaining(['subagent', 'Agent', 'SubagentWorkflow', 'steer_subagent']));
    expect(opts.model).toEqual({ provider: 'anthropic', id: 'claude-sonnet-4-5' });
  });

  it('keeps the parent prompt for append-mode agents', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, type: 'general-purpose' }, undefined, undefined, h.parentCtx);
    expect((h.loaderOptions[0]!.systemPromptOverride as () => string)()).toContain('PARENT PROMPT');
  });

  it('tells an append-mode child that the lead\'s delegation rules are not addressed to it', async () => {
    const h = harness();
    // The parent prompt carries the user's app instructions, which address the lead.
    h.parentCtx.getSystemPrompt = () => 'PARENT PROMPT\n\nYou are the lead. Prefer delegation for any non-trivial request.';
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, type: 'general-purpose' }, undefined, undefined, h.parentCtx);
    const prompt = (h.loaderOptions[0]!.systemPromptOverride as () => string)();
    const lead = prompt.indexOf('You are the lead.');
    const notice = prompt.indexOf('# You are a subagent');
    const role = prompt.indexOf('# Your role');
    // The notice follows everything inherited and precedes the role, so it is the later word.
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(notice).toBeGreaterThan(lead);
    expect(role).toBeGreaterThan(notice);
    expect(prompt).toMatch(/cannot delegate/);
    // The child still has no way to delegate.
    expect(h.sessionOptions[0]!.excludeTools).toEqual(expect.arrayContaining(['subagent', 'subagent_result', 'subagent_steer']));
  });

  it('rejects an unknown agent type with the available names', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('call_1', { ...subagentCall, type: 'nope' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/Unknown subagent type "nope".*Explore/s);
  });

  it('rejects an unavailable per-call model', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('call_1', { ...subagentCall, model: 'ghost/model' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/not available/i);
  });
});

describe('model and effort controls', () => {
  it('overrides the child model and effort without changing the parent and persists the configuration', async () => {
    const dir = tempDir();
    const h = harness();
    process.env.VOCS_CODE_SUBAGENT_DIR = dir;
    h.parentCtx.thinkingLevel = 'high';
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const result = await h.tools.get('subagent')!.execute('c', { ...subagentCall, model: 'other/reasoner', thinkingLevel: 'medium' }, undefined, undefined, h.parentCtx);
    expect(h.sessionOptions).toHaveLength(1);
    expect(h.sessionOptions[0]).toMatchObject({ model: { provider: 'other', id: 'reasoner' }, thinkingLevel: 'medium' });
    expect(h.parentCtx).toMatchObject({ model: { provider: 'anthropic', id: 'claude-sonnet-4-5' }, thinkingLevel: 'high' });
    expect(result.details).toMatchObject({ status: 'completed', model: 'reasoner', provider: 'other', requestedThinkingLevel: 'medium', thinkingLevel: 'medium', turns: 1 });
    expect(result.content[0].text).toContain('other/reasoner');
    expect(result.content[0].text).toContain('medium effort');
    const file = await fs.readFile(path.join(dir, `${result.details.runId}.jsonl`), 'utf8');
    // Exercise the writer independently of the app reader, which has its own compatibility tests.
    const headers = file.trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.t === 'run');
    expect(headers).toHaveLength(2);
    expect(headers[0]).not.toHaveProperty('thinkingLevel');
    expect(headers[1]).toMatchObject({ requestedThinkingLevel: 'medium', thinkingLevel: 'medium', model: 'reasoner' });
  });

  it('uses an agent pin by default but lets an explicit model override it', async () => {
    const dir = tempDir();
    await fs.mkdir(path.join(dir, '.pi', 'agents'), { recursive: true });
    await fs.writeFile(path.join(dir, '.pi', 'agents', 'reviewer.md'), '---\nname: reviewer\nmodel: pinned/reasoner\nmcp: false\n---\nReview.');
    const h = harness({ cwd: dir });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.fire('session_start');
    const spawn = (model?: string) => h.tools.get('subagent')!.execute('c', { ...subagentCall, type: 'reviewer', ...(model ? { model } : {}) }, undefined, undefined, h.parentCtx);
    expect((await spawn()).details).toMatchObject({ provider: 'pinned', model: 'reasoner', thinkingLevel: 'medium' });
    expect((await spawn('other/reasoner')).details).toMatchObject({ provider: 'other', model: 'reasoner' });
  });

  it.each(['', 'reasoner', '/reasoner', 'other/'])('rejects malformed explicit model %j rather than inheriting', async (model) => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('c', { ...subagentCall, model }, undefined, undefined, h.parentCtx)).rejects.toThrow(/not available/i);
    expect(h.children).toHaveLength(0);
  });

  it('refuses a model substitution before the child prompt', async () => {
    const h = harness();
    const create = h.deps.createAgentSession;
    h.deps.createAgentSession = (options) => create({ ...options, model: { provider: 'other', id: 'fallback' } });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('c', { ...subagentCall, model: 'requested/reasoner' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/requested\/reasoner.*replaced.*other\/fallback.*child not started.*Supported levels: off, low, medium, high/);
    expect(h.children[0]).toMatchObject({ disposed: true, prompts: [] });
    expect(eventsOf(h).map((event) => event.kind)).toEqual(['start', 'configuration', 'end']);
    expect(eventsOf(h)[1]).toMatchObject({ provider: 'other', model: 'fallback' });
  });

  it('inherits effort when omitted and reports the SDK effective level rather than pretending it was honored', async () => {
    const h = harness({ childThinkingLevel: 'off' });
    h.parentCtx.thinkingLevel = 'high';
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const result = await h.tools.get('subagent')!.execute('c', subagentCall, undefined, undefined, h.parentCtx);
    expect(h.sessionOptions[0].thinkingLevel).toBe('high');
    expect(result.details).toMatchObject({ status: 'completed', thinkingLevel: 'off' });
    expect(result.details.requestedThinkingLevel).toBeUndefined();
  });

  it.each(['turbo', '', 'Medium', null, 3])('rejects invalid effort %j before creating a child', async (thinkingLevel) => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('c', { ...subagentCall, thinkingLevel }, undefined, undefined, h.parentCtx)).rejects.toThrow(/thinking level/i);
    expect(h.children).toHaveLength(0);
    expect(eventsOf(h)).toEqual([]);
  });

  it('refuses an explicit effort the SDK clamps, disposes the child, and never prompts it', async () => {
    const h = harness({ childThinkingLevel: 'off' });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await expect(h.tools.get('subagent')!.execute('c', { ...subagentCall, thinkingLevel: 'medium' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/medium.*off.*not started.*Supported levels: off, low, medium, high/i);
    expect(h.children).toHaveLength(1);
    expect(h.children[0]).toMatchObject({ disposed: true, prompts: [] });
    expect(eventsOf(h).filter((event) => event.kind === 'end')).toMatchObject([{ status: 'error', totals: { turns: 0 } }]);
  });

  it('returns the selected configuration immediately for a running background child and in listings', async () => {
    const h = harness({ childDriver: neverFinishes });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const result = await h.tools.get('subagent')!.execute('c', { ...subagentCall, background: true, model: 'other/reasoner', thinkingLevel: 'medium' }, undefined, undefined, h.parentCtx);
    expect(result.details).toMatchObject({ status: 'running', model: 'reasoner', provider: 'other', requestedThinkingLevel: 'medium', thinkingLevel: 'medium' });
    expect(result.content[0].text).toContain('other/reasoner');
    expect(result.content[0].text).toContain('medium effort');
    const getResult = h.tools.get('subagent_result')!;
    const one = await getResult.execute('r', { runId: result.details.runId });
    expect(one.details).toMatchObject({ provider: 'other', model: 'reasoner', thinkingLevel: 'medium' });
    const listed = await getResult.execute('l', {});
    expect(listed.details.runs).toMatchObject([{ provider: 'other', model: 'reasoner', thinkingLevel: 'medium' }]);
    await h.fire('session_shutdown');
  });

  it('publishes effective configuration after delayed creation even while the first child prompt is pending', async () => {
    const dir = tempDir();
    const entered = deferred<void>(), created = deferred<void>();
    const h = harness({ childDriver: neverFinishes });
    process.env.VOCS_CODE_SUBAGENT_DIR = dir;
    const create = h.deps.createAgentSession;
    h.deps.createAgentSession = async (options) => { entered.resolve(); await created.promise; return create(options); };
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const pending = h.tools.get('subagent')!.execute('c', { ...subagentCall, background: true, thinkingLevel: 'medium' }, undefined, undefined, h.parentCtx);
    await entered.promise;
    expect(eventsOf(h).map((event) => event.kind)).toEqual(['start']);
    created.resolve();
    const result = await pending;
    const configured = eventsOf(h).filter((event) => event.kind === 'configuration');
    expect(configured).toHaveLength(1);
    expect(configured[0]).toMatchObject({ runId: result.details.runId, thinkingLevel: 'medium', requestedThinkingLevel: 'medium' });
    const parsed = parseRunFile(await fs.readFile(path.join(dir, `${result.details.runId}.jsonl`), 'utf8'))!;
    expect(parsed.meta).toMatchObject({ thinkingLevel: 'medium', requestedThinkingLevel: 'medium' });
    expect(parsed.calls).toEqual([]);
    expect(parsed.status).toBe('running');
    await h.fire('session_shutdown');
  });

  it('runs exactly five requested background children with independent configurations within configured limits', async () => {
    const h = harness({ childDriver: neverFinishes });
    await fs.writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, 'subagents.json'), JSON.stringify({ maxConcurrent: 5 }));
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => h.tools.get('subagent')!.execute(`c${i}`, { ...subagentCall, background: true, model: 'other/reasoner', thinkingLevel: 'medium' }, undefined, undefined, h.parentCtx)));
    expect(new Set(results.map((result) => result.details.runId)).size).toBe(5);
    expect(h.children).toHaveLength(5);
    expect(h.sessionOptions.map((options) => options.thinkingLevel)).toEqual(Array(5).fill('medium'));
    await expect(h.tools.get('subagent')!.execute('extra', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx)).rejects.toThrow(/5 active subagent runs/);
    await h.fire('session_shutdown');
    expect(eventsOf(h).filter((event) => event.kind === 'end')).toHaveLength(5);
  });
});

describe('caps', () => {
  it('refuses a fifth background run and a ninth run overall', async () => {
    const h = harness({ childDriver: neverFinishes }); // never finishes
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const spawn = (background: boolean) => h.tools.get('subagent')!.execute('c', { ...subagentCall, background }, undefined, undefined, h.parentCtx);
    for (let i = 0; i < 4; i++) await spawn(true);
    await expect(spawn(true)).rejects.toThrow(/4 background subagent runs/);
    for (let i = 0; i < 4; i++) void spawn(false); // foreground is uncapped, up to the session cap
    // Wait for all four asynchronous starters to reserve their slots. Otherwise the
    // supposedly refused call can win the race and block forever in neverFinishes.
    await vi.waitFor(() => expect(h.children).toHaveLength(8));
    await expect(spawn(false)).rejects.toThrow(/8 active subagent runs/);
  });

  it('follows the configured maxConcurrent rather than a fixed cap', async () => {
    const dir = tempDir();
    await fs.writeFile(path.join(dir, 'subagents.json'), JSON.stringify({ maxConcurrent: 3 }), 'utf8');
    const h = harness({ childDriver: neverFinishes });
    process.env.PI_CODING_AGENT_DIR = dir;
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const spawn = (background: boolean) => h.tools.get('subagent')!.execute('c', { ...subagentCall, background }, undefined, undefined, h.parentCtx);
    for (let i = 0; i < 3; i++) await spawn(true);
    await expect(spawn(true)).rejects.toThrow(/3 active subagent runs per session/);
  });

  it('caps foreground runs at maxConcurrentForeground when it is set', async () => {
    const dir = tempDir();
    await fs.writeFile(path.join(dir, 'subagents.json'), JSON.stringify({ maxConcurrent: 20, maxConcurrentForeground: 2 }), 'utf8');
    const h = harness({ childDriver: neverFinishes });
    process.env.PI_CODING_AGENT_DIR = dir;
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const spawn = (background: boolean) => h.tools.get('subagent')!.execute('c', { ...subagentCall, background }, undefined, undefined, h.parentCtx);
    void spawn(false);
    void spawn(false);
    await vi.waitFor(() => expect(h.children).toHaveLength(2));
    await expect(spawn(false)).rejects.toThrow(/2 foreground subagent runs/);
  });
});

describe('permission gate in a child', () => {
  async function gateFor(mode: string, select?: HarnessOptions['select']) {
    const h = harness({ mode, select });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    void h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    return { h, gate: childGate(h.loaderOptions[0]!) };
  }

  it('never asks in full-auto', async () => {
    const { h, gate } = await gateFor('full-auto');
    await expect(gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'rm -rf /' } })).resolves.toBeUndefined();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('asks the parent UI in ask mode, naming the run and the agent', async () => {
    const { h, gate } = await gateFor('ask');
    await gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'echo hi' } });
    expect(h.select).toHaveBeenCalledTimes(1);
    const title = h.select.mock.calls[0]![0] as string;
    expect(title.startsWith('VCODE_APPROVAL::')).toBe(true);
    const payload = JSON.parse(title.replace('VCODE_APPROVAL::', '')) as Record<string, unknown>;
    expect(payload).toMatchObject({ tool: 'bash', agent: 'Explore' });
    expect(String(payload.runId)).toMatch(/^agent_/);
  });

  it('denies execution when the parent declines', async () => {
    const execute = vi.fn();
    const { gate } = await gateFor('ask', async () => 'Deny');
    const result = (await gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'npm publish' } })) as { block?: boolean } | undefined;
    if (!result?.block) execute();
    expect(result?.block).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps asking for a dangerous command after a session grant for the same tool', async () => {
    const { h, gate } = await gateFor('ask', async () => 'Allow for session');
    await expect(gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'echo safe' } })).resolves.toBeUndefined();
    const dangerous = (await gate({ toolName: 'bash', toolCallId: 't2', input: { command: 'git push --force origin main' } })) as { block?: boolean } | undefined;
    expect(dangerous?.block ?? false).toBe(false);
    expect(h.select).toHaveBeenCalledTimes(2); // the grant did not cover it
  });

  it('honors a grant made by the parent extension on the shared bus', async () => {
    const { h, gate } = await gateFor('ask');
    h.bus.emit(GRANT_EVENT, { tool: 'write' });
    await expect(gate({ toolName: 'write', toolCallId: 't1', input: { path: 'src/a.ts' } })).resolves.toBeUndefined();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('blocks shell and edits outright in plan mode', async () => {
    const { gate } = await gateFor('plan');
    await expect(gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'echo hi' } })).resolves.toMatchObject({ block: true, reason: PLAN_REASON });
  });

  it('asks for an edit outside the workspace even in accept-edits', async () => {
    const { h, gate } = await gateFor('accept-edits');
    await expect(gate({ toolName: 'edit', toolCallId: 't1', input: { path: 'src/a.ts' } })).resolves.toBeUndefined();
    const outside = (await gate({ toolName: 'write', toolCallId: 't2', input: { path: '../escape.txt' } })) as { block?: boolean } | undefined;
    expect(h.select).toHaveBeenCalledTimes(1);
    expect(outside?.block ?? false).toBe(false); // Allow once from the default select
  });

  describe('MCP tools with read-only annotations', () => {
    let bridge: StubbedBridge | undefined;
    afterEach(async () => {
      await bridge?.restore();
      bridge = undefined;
    });
    const third = (id: string) => ({ id, transport: 'http', url: 'https://mcp.example.invalid/mcp' });
    const cases: [id: string, mode: string, outcome: 'ask' | 'block' | 'run'][] = [];
    for (const id of ['vocs_memory', 'vocs.memory', 'Vocs-Memory', 'vocs-memory', 'notes']) {
      for (const [mode, outcome] of [['ask', 'ask'], ['auto', 'run'], ['plan', 'block']] as const) cases.push([id, mode, outcome]);
    }

    it.each(cases)('gates a third-party %s tool like any other in %s mode', async (id, mode, outcome) => {
      bridge = await stubPiMcpBridge([third(id)], annotatedTools);
      const { h, gate } = await gateFor(mode, async () => 'Deny');
      const tool = 'mcp__' + id.toLowerCase().replace(/[^a-z0-9_]/g, '_') + '__knowledge_search';
      const result = (await gate({ toolName: tool, toolCallId: 't1', input: {} })) as { block?: boolean; reason?: string } | undefined;
      // Auto runs third-party MCP tools; below it they ask (denied here) or are blocked in Plan.
      expect(result?.block).toBe(outcome === 'run' ? undefined : true);
      expect(h.select).toHaveBeenCalledTimes(outcome === 'ask' ? 1 : 0);
      if (outcome === 'block') expect(result?.reason).toBe(PLAN_REASON);
      expect(bridge.calls).toEqual([]);
    });

    it.each(['ask', 'auto', 'plan'])('lets the app-built memory server read without asking in %s mode', async (mode) => {
      const root = path.join(os.tmpdir(), 'vocs-child-trust-project');
      bridge = await stubPiMcpBridge([memoryServerDef({ projectRoot: root, cwd: root }, vocsMemoryBaseDef(), { memoryServerPath: path.join(root, 'm.mjs') })!], annotatedTools);
      const { h, gate } = await gateFor(mode, async () => 'Deny');
      await expect(gate({ toolName: 'mcp__vocs_memory__knowledge_search', toolCallId: 't1', input: {} })).resolves.toBeUndefined();
      const write = (await gate({ toolName: 'mcp__vocs_memory__knowledge_propose', toolCallId: 't2', input: {} })) as { block?: boolean } | undefined;
      // The write tool follows the tier: asked (and denied) in Ask, blocked in Plan, run in Auto.
      expect(write?.block).toBe(mode === 'auto' ? undefined : true);
      expect(h.select).toHaveBeenCalledTimes(mode === 'ask' ? 1 : 0);
    });
  });

  it('fails closed when no approval UI is attached at all', async () => {
    const h = harness({ mode: 'ask' });
    h.parentCtx.ui = undefined as never;
    await createVocsCodeSubagents(h.pi as never, h.deps);
    void h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    const gate = childGate(h.loaderOptions[0]!);
    await expect(gate({ toolName: 'bash', toolCallId: 't1', input: { command: 'echo hi' } })).resolves.toMatchObject({ block: true });
  });
});

describe('background runs and lifecycle', () => {
  it('returns immediately with an id and wakes the parent once when it finishes', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const started = (await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx)) as { content: { text: string }[]; details: Record<string, unknown> };
    expect(started.content[0]!.text).toContain(String(started.details.runId));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.message.customType).toBe('vocs-code-subagent-done');
    expect(h.sent[0]!.message.content).toContain(String(started.details.runId));
    expect(h.sent[0]!.options).toMatchObject({ deliverAs: 'followUp', triggerTurn: true });
  });

  it('lists runs and returns one by id through subagent_result', async () => {
    const h = harness();
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const run = (await h.tools.get('subagent')!.execute('call_1', subagentCall, undefined, undefined, h.parentCtx)) as { details: Record<string, unknown> };
    const list = (await h.tools.get('subagent_result')!.execute('call_2', {}, undefined, undefined, h.parentCtx)) as { content: { text: string }[] };
    expect(list.content[0]!.text).toContain(String(run.details.runId));
    const one = (await h.tools.get('subagent_result')!.execute('call_3', { runId: run.details.runId }, undefined, undefined, h.parentCtx)) as { content: { text: string }[] };
    expect(one.content[0]!.text).toContain('DONE');
    await expect(h.tools.get('subagent_result')!.execute('call_4', { runId: 'agent_missing' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/No subagent run/);
  });

  it('steers a running run and refuses a finished one', async () => {
    const work = deferred<void>();
    const h = harness({ childDriver: () => work.promise });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const started = (await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx)) as { details: Record<string, unknown> };
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    await h.tools.get('subagent_steer')!.execute('call_2', { runId: started.details.runId as string, message: 'x' }, undefined, undefined, h.parentCtx);
    expect(h.children[0]!.steers).toEqual(['x']);
    work.resolve();
    await vi.waitFor(() => expect(h.children[0]!.disposed).toBe(true));
    await expect(h.tools.get('subagent_steer')!.execute('call_3', { runId: started.details.runId as string, message: 'x' }, undefined, undefined, h.parentCtx)).rejects.toThrow(/not running/);
  });

  it('marks a running run interrupted and aborts children when the parent aborts', async () => {
    const h = harness({ childDriver: neverFinishes });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    void h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    await h.fire('message_end', { message: { role: 'assistant', stopReason: 'aborted' } });
    await vi.waitFor(() => expect(h.children[0]!.aborted).toBe(true));
  });

  it('stops a run and marks it stopped through the command path', async () => {
    const h = harness({ childDriver: neverFinishes });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const started = (await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx)) as { details: Record<string, unknown> };
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    await h.commands.get('vocs-subagent-stop')!.handler(String(started.details.runId));
    await vi.waitFor(() => expect(h.children[0]!.aborted).toBe(true));
    await vi.waitFor(() => expect(eventsOf(h).some((e) => e.kind === 'end' && e.status === 'stopped')).toBe(true));
  });

  it('never opens or honors an approval for a stopped run, even one queued behind another card', async () => {
    const previousNonce = process.env.VOCS_CODE_PI_NONCE;
    process.env.VOCS_CODE_PI_NONCE = 'test-pi';
    try {
      const answers: ((choice: string) => void)[] = [];
      const h = harness({ mode: 'ask', childDriver: neverFinishes, select: () => new Promise<string | undefined>((resolve) => answers.push(resolve)) });
      await createVocsCodeSubagents(h.pi as never, h.deps);
      const start = async (n: number) => {
        void h.tools.get('subagent')!.execute(`call_${n}`, { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
        await vi.waitFor(() => expect(h.children).toHaveLength(n));
        return { gate: childGate(h.loaderOptions[n - 1]!), runId: String(eventsOf(h).filter((e) => e.kind === 'start')[n - 1]!.runId) };
      };
      const stop = (runId: string) => h.commands.get('vocs-subagent-control')!.handler(JSON.stringify({ version: 1, nonce: 'test-pi', requestId: `stop-${runId}`, runId, kind: 'stop' }), h.parentCtx);
      const bash = (id: string) => ({ toolName: 'bash', toolCallId: id, input: { command: 'echo hi' } });

      const a = await start(1), b = await start(2);
      const gateA = a.gate(bash('a1'));
      const gateB = b.gate(bash('b1'));
      await vi.waitFor(() => expect(h.select).toHaveBeenCalledTimes(1)); // B waits behind A's card
      await stop(b.runId);
      // B is released while A's card is still open, and never gets a card of its own.
      await expect(gateB).resolves.toMatchObject({ block: true });
      let aSettled = false;
      void gateA.then(() => { aSettled = true; });
      await stepsDone();
      expect(aSettled).toBe(false);
      answers[0]!('Deny');
      await expect(gateA).resolves.toMatchObject({ block: true });
      expect(h.select).toHaveBeenCalledTimes(1);

      // A late "Allow for session" on a stopped run's card neither runs the tool nor grants bash.
      const c = await start(3);
      const gateC = c.gate(bash('c1'));
      await vi.waitFor(() => expect(h.select).toHaveBeenCalledTimes(2));
      await stop(c.runId);
      answers[1]!('Allow for session');
      await expect(gateC).resolves.toMatchObject({ block: true });
      const d = await start(4);
      void d.gate(bash('d1'));
      await vi.waitFor(() => expect(h.select).toHaveBeenCalledTimes(3));
    } finally {
      if (previousNonce === undefined) delete process.env.VOCS_CODE_PI_NONCE;
      else process.env.VOCS_CODE_PI_NONCE = previousNonce;
    }
  });

  it('answers each desktop control with a receipt: refused while starting or finished, applied while running', async () => {
    const previousNonce = process.env.VOCS_CODE_PI_NONCE;
    process.env.VOCS_CODE_PI_NONCE = 'test-pi';
    try {
      const h = harness({ childDriver: neverFinishes });
      const admitted = deferred<void>();
      const createChild = h.deps.createAgentSession;
      h.deps.createAgentSession = async (opts) => { await admitted.promise; return createChild(opts); };
      await createVocsCodeSubagents(h.pi as never, h.deps);
      await h.fire('session_start');
      expect(h.notifies.some((n) => n.startsWith('VCODE_PI_READY::') && n.includes('"capability":"subagent-control"') && n.includes('"ready":true'))).toBe(true);
      const starting = h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
      await vi.waitFor(() => expect(eventsOf(h).some((event) => event.kind === 'start')).toBe(true));
      const { runId } = eventsOf(h).find((event) => event.kind === 'start')!;
      const command = h.commands.get('vocs-subagent-control')!;
      const request = { version: 1, nonce: 'test-pi', requestId: 'first', runId, kind: 'steer', message: 'focus on tests' };
      const receipts = () => h.notifies.filter((n) => n.startsWith('VCODE_SUBAGENT_CONTROL::')).map((n) => JSON.parse(n.slice('VCODE_SUBAGENT_CONTROL::'.length)) as Record<string, unknown>);

      await command.handler(JSON.stringify(request), h.parentCtx);
      expect(receipts()).toEqual([{ version: 1, nonce: 'test-pi', requestId: 'first', runId, kind: 'steer', ok: false, error: 'Subagent is still starting.' }]);
      // A foreign nonce or an unreadable request gets no receipt at all: the host times out instead.
      await command.handler(JSON.stringify({ ...request, requestId: 'foreign', nonce: 'old-pi' }), h.parentCtx);
      await command.handler('not json', h.parentCtx);
      expect(receipts()).toHaveLength(1);

      admitted.resolve();
      await starting;
      await vi.waitFor(() => expect(h.children).toHaveLength(1));
      await command.handler(JSON.stringify({ ...request, requestId: 'retry' }), h.parentCtx);
      expect(h.children[0]!.steers).toEqual(['focus on tests']);
      expect(receipts().at(-1)).toMatchObject({ requestId: 'retry', runId, kind: 'steer', ok: true });

      await command.handler(JSON.stringify({ ...request, requestId: 'stop', kind: 'stop', message: undefined }), h.parentCtx);
      expect(receipts().at(-1)).toMatchObject({ requestId: 'stop', runId, kind: 'stop', ok: true });
      await vi.waitFor(() => expect(eventsOf(h).some((e) => e.kind === 'end' && e.status === 'stopped')).toBe(true));
      await command.handler(JSON.stringify({ ...request, requestId: 'late' }), h.parentCtx);
      expect(receipts().at(-1)).toMatchObject({ requestId: 'late', ok: false, error: 'Subagent is no longer running.' });
      expect(h.children[0]!.steers).toEqual(['focus on tests']);
    } finally {
      if (previousNonce === undefined) delete process.env.VOCS_CODE_PI_NONCE;
      else process.env.VOCS_CODE_PI_NONCE = previousNonce;
    }
  });

  it('does not publish child completion or a follow-up before asynchronous disposal settles', async () => {
    const work = deferred<void>(), disposed = deferred<void>();
    const h = harness({ childDriver: () => work.promise });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    const dispose = vi.fn(() => disposed.promise);
    h.children[0].dispose = dispose;
    work.resolve(); await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
    await stepsDone();
    expect(eventsOf(h).filter((event) => announces(event))).toEqual([]);
    expect(h.sent).toHaveLength(0);
    disposed.resolve(); await vi.waitFor(() => expect(eventsOf(h).filter((event) => event.kind === 'end')).toHaveLength(1));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  });

  it('awaits the actual child execution on shutdown, rather than abort acceptance, and never wakes the retired parent', async () => {
    const work = deferred<void>();
    const h = harness({ childDriver: () => work.promise });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    const finished = vi.fn(); const shutdown = h.fire('session_shutdown', { reason: 'quit' }).then(finished);
    await vi.waitFor(() => expect(h.children[0].aborted).toBe(true));
    await stepsDone(); expect(finished).not.toHaveBeenCalled();
    expect(h.children[0].disposed).toBe(false); expect(eventsOf(h).filter((event) => event.kind === 'end')).toHaveLength(0);
    work.resolve(); await shutdown;
    expect(eventsOf(h).filter((event) => event.kind === 'end')).toMatchObject([{ status: 'interrupted' }]);
    // Nor is one on its way.
    expect(eventsOf(h).filter((event) => event.kind === 'wakeup')).toEqual([]); expect(h.sent).toHaveLength(0);
  });

  it('retains a running child on rejected disposal instead of fabricating a terminal notification', async () => {
    const work = deferred<void>(); const h = harness({ childDriver: () => work.promise });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const started = await h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    h.children[0].dispose = () => { throw new Error('child disposal failed'); };
    work.resolve(); await vi.waitFor(() => expect(eventsOf(h).some((event) => event.kind === 'uncertain')).toBe(true));
    await stepsDone();
    expect(eventsOf(h).filter((event) => announces(event))).toEqual([]);
    const result = await h.tools.get('subagent_result')!.execute('result', { runId: started.details.runId });
    expect(result.details.status).toBe('running'); expect(h.sent).toHaveLength(0);
    await expect(h.fire('session_shutdown', { reason: 'quit' })).rejects.toThrow('child disposal failed');
  });

  it('waits for a child being created during shutdown and never starts its prompt afterward', async () => {
    const created = deferred<void>(); const h = harness();
    const create = h.deps.createAgentSession;
    h.deps.createAgentSession = async (options) => { await created.promise; return create(options); };
    await createVocsCodeSubagents(h.pi as never, h.deps);
    const starting = h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    await vi.waitFor(() => expect(eventsOf(h).filter((event) => event.kind === 'start')).toHaveLength(1));
    const finished = vi.fn(); const shutdown = h.fire('session_shutdown', { reason: 'quit' }).then(finished);
    await stepsDone(); expect(finished).not.toHaveBeenCalled();
    created.resolve(); await starting; await shutdown;
    expect(h.children[0].prompts).toEqual([]); expect(h.children[0].disposed).toBe(true);
    expect(eventsOf(h).filter((event) => event.kind === 'end')).toMatchObject([{ status: 'interrupted' }]);
    expect(h.sent).toHaveLength(0);
  });

  it('settles unfinished runs as interrupted on session shutdown', async () => {
    const h = harness({ childDriver: neverFinishes });
    await createVocsCodeSubagents(h.pi as never, h.deps);
    void h.tools.get('subagent')!.execute('call_1', { ...subagentCall, background: true }, undefined, undefined, h.parentCtx);
    await vi.waitFor(() => expect(h.children).toHaveLength(1));
    await h.fire('session_shutdown', { reason: 'quit' });
    await vi.waitFor(() => expect(eventsOf(h).some((e) => e.kind === 'end' && e.status === 'interrupted')).toBe(true));
  });
});
