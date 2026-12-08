/** Built-in agent loop adapter: drives a provider directly and runs the local tool set, with approvals gated in-process. */
import type { EffortLevel, ModelInfo, ModelRef, PermissionMode, ProviderConfig, TranscriptItem, UserInput } from '../../../shared/types';
import { modelName } from '../../../shared/model-names';
import { fastModeSupport } from '../../../shared/fast-mode';
import { errorMessage, shortId, truncate } from '../../util/async';
import { TurnUsageTracker } from '../../util/turn-usage';
import { estimateCostUsd, findContextWindow, findPricing, STATIC_MODELS_BY_PROVIDER } from '../../models/static-models';
import { resolveProviderApiKey } from '../../models/providers';
import { gateAction, OPTIONS_ALLOW_DENY, PLAN_MODE_DENIAL } from '../permissions';
import { sessionAppendPrompt } from '../system-prompt';
import { formatToolTitle, normalizePlanEntries } from '../tool-presentation';
import type { HarnessAdapter, HarnessContext } from '../types';
import { anthropicStep, isAnthropicProvider, openaiStep, type NativeMessage, type StepResult } from './drivers';
import { NativeMcpSession } from './mcp-tools';
import { buildSystemPrompt } from './prompt';
import { fastModePricing } from './fast-mode-pricing';
import {
  NATIVE_TOOLS,
  editFileTool,
  fileVersionKey,
  globTool,
  grepTool,
  listDirTool,
  previewEdit,
  previewWrite,
  readFileTool,
  requiresPathApproval,
  runBash,
  writeFileTool,
  MAX_OUTPUT,
  type ToolExecResult
} from './tools';

const HISTORY_FILE = 'native-history.json';
const MAX_STEPS = 120;

interface PersistedHistory {
  version: 1 | 2;
  messages: NativeMessage[];
  /** A history snapshot immediately before each app user message, keyed by transcript item id. */
  boundaries?: Record<string, NativeMessage[]>;
}

export class NativeAdapter implements HarnessAdapter {
  readonly id = 'native' as const;
  private history: NativeMessage[] = [];
  private boundaries: Record<string, NativeMessage[]> = {};
  private _busy = false;
  private abort: AbortController | null = null;
  private queue: UserInput[] = [];
  private steer: UserInput[] = [];
  private model: ModelRef | null = null;
  private effort: EffortLevel | undefined;
  private fastMode = false;
  private sessionAllowed = new Set<string>();
  // Intentionally never persisted: resumed sessions must re-read before changing files.
  private readVersions = new Map<string, { fingerprint: string; total: number; ranges: [number, number][] }>();
  private readonly usage: TurnUsageTracker;
  private started = false;
  private disposed = false;
  /** MCP servers this session is the client for; connected at start, closed at dispose. */
  private mcp: NativeMcpSession | null = null;
  private currentPlanId: string | null = null;

  constructor(private readonly ctx: HarnessContext) {
    this.usage = new TurnUsageTracker(ctx.session().usage);
  }

  get busy(): boolean {
    return this._busy;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const meta = this.ctx.session();
    const saved = await this.ctx.readJson<PersistedHistory>(HISTORY_FILE);
    if (saved?.messages) {
      this.history = saved.messages;
      this.boundaries = saved.boundaries ?? {};
      // A crash or kill mid-tool-run can leave tool calls without results, which every provider rejects.
      if (this.repairDanglingToolCalls('The app was closed before this tool finished.')) await this.persist();
    }
    this.model = meta.activeModel ?? meta.config.model ?? this.defaultModel();
    this.effort = this.ctx.effort();
    this.fastMode = meta.config.fastMode === true;
    this.reportFastMode();
    this.ctx.log('info', `native loop: model=${this.model ? modelName(this.model.provider, this.model.model) : 'none configured'}${this.effort ? ` effort=${this.effort}` : ''}, ${this.history.length} history message(s) restored`);
    if (!this.model) this.ctx.log('warn', 'native loop has no usable model: no enabled provider with a key; the first message will fail');
    if (this.model) this.ctx.updateMeta({ activeModel: this.model });
    this.ctx.updateRef({ nativeHistory: true });
    await this.connectMcp();
    this.ctx.emit({ type: 'status', status: 'idle' });
    this.ctx.emit({ type: 'models', models: await this.listModels() });
  }

  /** The built-in tools plus whatever the configured MCP servers expose. */
  private allTools() {
    return this.mcp?.tools.length ? [...NATIVE_TOOLS, ...this.mcp.tools] : NATIVE_TOOLS;
  }

  /**
   * Connects to the session's MCP servers. A server that does not answer is reported in the
   * transcript and left out; the session must still start.
   */
  private async connectMcp(): Promise<void> {
    let servers;
    try {
      servers = await this.ctx.mcpServers();
    } catch (e) {
      this.ctx.log('warn', `native mcp: could not resolve servers: ${errorMessage(e)}`);
      return;
    }
    if (!servers.length) return;
    const session = await NativeMcpSession.connect(servers, { cwd: this.ctx.session().cwd, log: (level, message) => this.ctx.log(level, message) });
    this.mcp = session;
    for (const failure of session.failures) {
      this.ctx.emit({
        type: 'item.upsert',
        item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'warn', text: `MCP server "${failure.serverId}" is unavailable for this session: ${failure.error}` }
      });
    }
    if (session.tools.length) this.ctx.log('info', `native mcp: ${session.tools.length} tool(s) from ${session.servers.join(', ')}`);
  }

  private defaultModel(): ModelRef | null {
    const s = this.ctx.settings();
    for (const p of s.providers.filter((p) => p.enabled)) {
      const models = p.models.length ? p.models : STATIC_MODELS_BY_PROVIDER[p.id] ?? [];
      const def = models.find((m) => m.isDefault) ?? models[0];
      if (def && (p.hasApiKey || (p.envKey && process.env[p.envKey]) || p.kind === 'ollama' || p.kind === 'lmstudio')) return { provider: p.id, model: def.id };
    }
    return null;
  }

  private provider(): ProviderConfig {
    const s = this.ctx.settings();
    const id = this.model?.provider;
    const p = s.providers.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown provider "${id}". Configure it under Settings → Providers.`);
    return p;
  }

  async listModels(): Promise<ModelInfo[]> {
    const s = this.ctx.settings();
    const out: ModelInfo[] = [];
    for (const p of s.providers.filter((p) => p.enabled)) {
      const models = p.models.length ? p.models : STATIC_MODELS_BY_PROVIDER[p.id] ?? [];
      out.push(...models.map((m) => ({ ...m, provider: p.id })));
    }
    return out;
  }

  async send(input: UserInput): Promise<void> {
    if (!this.started) await this.start();
    if (this._busy) {
      if (input.mode === 'steer') this.steer.push(input);
      else this.queue.push(input);
      this.reportQueued();
      return;
    }
    if (!this.model) throw new Error('No model selected. Add a provider API key in Settings and pick a model.');
    this.appendInput(input);
    void this.runTurn();
  }

  private reportQueued(): void {
    this.ctx.updateMeta({ queued: this.queue.length + this.steer.length });
  }

  private appendInput(input: UserInput, inlineSteer = false): void {
    if (input.transcriptItemId) this.boundaries[input.transcriptItemId] = structuredClone(this.history);
    this.history.push({ role: 'user', text: inlineSteer ? `[steer] ${input.text}` : input.text, images: input.images });
  }

  private takeFollowUp(): void {
    const input = this.steer.shift() ?? this.queue.shift();
    if (input) this.appendInput(input);
    this.reportQueued();
  }

  async rewindToUserMessage(itemId: string): Promise<boolean> {
    if (this._busy) return false;
    const boundary = this.boundaries[itemId];
    if (!boundary) return false;
    this.history = structuredClone(boundary);
    // Boundaries from the discarded branch might otherwise restore context that no longer exists.
    this.boundaries = {};
    this.readVersions.clear();
    this.queue = [];
    this.steer = [];
    this.ctx.updateMeta({ queued: 0 });
    await this.persist();
    return true;
  }

  private async runTurn(needsFollowUp = false): Promise<void> {
    // Remember which input started setup. A later steer can take priority at dispatch,
    // but if setup is interrupted, only the original input is retained in history.
    const setupQueue = needsFollowUp ? (this.steer.length ? this.steer : this.queue) : undefined;
    this._busy = true;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const startedAt = Date.now();
    this.currentPlanId = null;
    this.usage.beginTurn();
    const turnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    let turnCost = 0;
    let unknownFastCostReported = false;
    this.reportFastMode();
    let status: 'completed' | 'interrupted' | 'failed' = 'completed';
    let error: string | undefined;
    this.ctx.emit({ type: 'status', status: 'running' });
    try {
      const provider = this.provider();
      const apiKey = await resolveProviderApiKey(provider, (id) => this.ctx.getApiKey(id));
      if (!apiKey && !['ollama', 'lmstudio'].includes(provider.kind)) throw new Error(`No API key for ${provider.name}. Add one under Settings → Providers or set ${provider.envKey ?? 'the API key env var'}.`);
      const model = this.model!;
      const pricing = findPricing(provider.id, model.model, provider.models);

      for (let step = 0; step < MAX_STEPS; step++) {
        if (signal.aborted) break;
        const system = await buildSystemPrompt(this.ctx.session().cwd, { planMode: this.ctx.permissionMode() === 'plan', append: sessionAppendPrompt(this.ctx.session(), await this.ctx.appInstructions?.()), model });
        // Don't consume pending inputs until dispatch is possible. A steer can arrive (or
        // an interrupt can land) during prompt preparation, even on a queued follow-up.
        if (signal.aborted) break;
        if (needsFollowUp) {
          this.takeFollowUp();
          needsFollowUp = false;
        } else if (this.steer.length) {
          for (const input of this.steer.splice(0)) this.appendInput(input, true);
          this.reportQueued();
        }
        const assistant: Extract<TranscriptItem, { kind: 'assistant' }> = { id: shortId('a_'), kind: 'assistant', ts: Date.now(), text: '', thinking: '', streaming: true, model: model.model };
        let emitted = false;
        const ensure = () => {
          if (!emitted) {
            emitted = true;
            this.ctx.emit({ type: 'item.upsert', item: { ...assistant } });
          }
        };
        const params = {
          provider,
          apiKey,
          model: model.model,
          system,
          history: this.history,
          tools: this.ctx.permissionMode() === 'plan' ? this.allTools().filter((t) => !t.mutating) : this.allTools(),
          effort: this.effort,
          fastMode: this.fastMode && fastModeSupport(this.id, model, this.ctx.settings().providers).supported,
          onFastMode: (fast: boolean, detail?: string) => this.ctx.updateMeta({ fastModeStatus: { state: fast ? 'on' : 'unavailable', detail } }),
          signal,
          sessionId: this.ctx.session().id,
          onText: (d: string) => {
            ensure();
            assistant.text += d;
            this.ctx.emit({ type: 'item.delta', id: assistant.id, textDelta: d });
          },
          onReasoning: (d: string) => {
            ensure();
            assistant.thinking = (assistant.thinking ?? '') + d;
            this.ctx.emit({ type: 'item.delta', id: assistant.id, thinkingDelta: d });
          }
        };
        const result: StepResult = isAnthropicProvider(provider) ? await anthropicStep(params) : await openaiStep(params);
        assistant.text = result.text || assistant.text;
        assistant.thinking = result.reasoning || assistant.thinking;
        assistant.streaming = false;
        if (assistant.text || assistant.thinking) {
          ensure();
          this.ctx.emit({ type: 'item.upsert', item: { ...assistant } });
        }
        turnUsage.inputTokens += result.usage.inputTokens;
        turnUsage.outputTokens += result.usage.outputTokens;
        turnUsage.cacheReadTokens += result.usage.cacheReadTokens;
        turnUsage.cacheWriteTokens += result.usage.cacheWriteTokens;
        turnUsage.reasoningTokens += result.usage.reasoningTokens;
        const billedFast = result.fastMode ?? params.fastMode;
        const stepPricing = billedFast ? fastModePricing(model.model, result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens) : pricing;
        if (billedFast && !stepPricing && !unknownFastCostReported) {
          unknownFastCostReported = true;
          this.ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'warn', text: 'Fast-mode pricing is unavailable for this model/context. Reported spend excludes these requests; check the provider bill for the full cost.' } });
        }
        const stepCost = estimateCostUsd(stepPricing, { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens: result.usage.cacheReadTokens, cacheWriteTokens: result.usage.cacheWriteTokens });
        turnCost += stepCost;
        this.usage.addUsage({ ...result.usage, costUsd: stepCost });
        const stepContextTokens = result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens + result.usage.outputTokens;
        const info = provider.models.find((m) => m.id === model.model) ?? (STATIC_MODELS_BY_PROVIDER[provider.id] ?? []).find((m) => m.id === model.model);
        const contextWindow = (typeof info?.contextWindow === 'number' && Number.isFinite(info.contextWindow) && info.contextWindow > 0 ? info.contextWindow : undefined)
          ?? findContextWindow(provider.id, model.model, provider.models);
        if (stepContextTokens > 0 || contextWindow) {
          this.usage.setCumulative({
            ...(stepContextTokens > 0 ? { contextTokens: stepContextTokens } : {}),
            ...(contextWindow ? { contextWindow } : {})
          });
        }
        this.ctx.emit({ type: 'usage', totals: this.usage.snapshot() });

        this.history.push({
          role: 'assistant',
          text: result.text,
          reasoning: result.reasoning || undefined,
          toolCalls: result.toolCalls,
          anthropicContent: isAnthropicProvider(provider) ? result.rawContent : undefined,
          anthropicModel: isAnthropicProvider(provider) ? model.model : undefined
        });
        await this.persist();
        if (!result.toolCalls.length) break;

        for (const call of result.toolCalls) {
          if (signal.aborted) break;
          const res = await this.executeTool(call, signal);
          this.history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: res.output, isError: res.isError });
        }
        await this.persist();
      }
      if (signal.aborted) status = 'interrupted';
    } catch (e) {
      if (signal.aborted) status = 'interrupted';
      else {
        status = 'failed';
        // A setup error still owns one attempted follow-up, just like a failed normal send.
        // Otherwise a persistent setup error would keep starting turns on the same input.
        if (needsFollowUp) this.takeFollowUp();
        error = errorMessage(e);
        if (this.fastMode) this.ctx.updateMeta({ fastModeStatus: { state: 'unavailable', detail: error } });
        this.ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'error', text: error } });
      }
    } finally {
      if (status === 'interrupted' && needsFollowUp && setupQueue) {
        const input = setupQueue.shift();
        if (input) this.appendInput(input);
        this.reportQueued();
      }
      // Every tool_use must be answered before the next request, even after an interrupt or error.
      this.repairDanglingToolCalls(status === 'interrupted' ? 'Interrupted by the user before this tool ran.' : 'The tool did not run because the turn failed.');
      const completed = this.usage.finishTurn();
      const completedUsage = completed.usage;
      this.ctx.emit({ type: 'usage', totals: completed.totals });
      this.ctx.emit({ type: 'item.upsert', item: { id: shortId('turn_'), kind: 'turn', ts: Date.now(), status, durationMs: Date.now() - startedAt, costUsd: completedUsage?.costUsd ?? turnCost, usage: completedUsage ? { inputTokens: completedUsage.inputTokens, outputTokens: completedUsage.outputTokens, cacheReadTokens: completedUsage.cacheReadTokens, cacheWriteTokens: completedUsage.cacheWriteTokens, reasoningTokens: completedUsage.reasoningTokens } : turnUsage, error } });
      this._busy = false;
      this.abort = null;
      try {
        await this.persist();
      } catch (e) {
        this.ctx.log('warn', `native: persist failed: ${errorMessage(e)}`);
      }
      this.ctx.emit({ type: 'status', status: 'idle' });
      if (!this.disposed && !this._busy && (this.steer.length || this.queue.length)) void this.runTurn(true);
    }
  }

  private async executeTool(call: { id: string; name: string; args: Record<string, unknown> }, signal: AbortSignal): Promise<ToolExecResult> {
    const mcpTool = this.mcp?.tools.find((t) => t.name === call.name) ?? null;
    const def = this.allTools().find((t) => t.name === call.name);
    const cwd = this.ctx.session().cwd;
    const args = call.args ?? {};
    const summary =
      typeof args.command === 'string'
        ? (args.command as string)
        : typeof args.path === 'string'
          ? (args.path as string)
          : typeof args.pattern === 'string'
            ? (args.pattern as string)
            : call.name === 'update_plan' && Array.isArray(args.steps)
              ? `${args.steps.length} step${args.steps.length === 1 ? '' : 's'}`
              : truncate(JSON.stringify(args), 200, '…');
    const title = mcpTool
      ? formatToolTitle(call.name, args, { mcpServer: mcpTool.serverId, mcpTool: mcpTool.toolName })
      : formatToolTitle(call.name, args);
    const item: Extract<TranscriptItem, { kind: 'tool' }> = {
      id: call.id || shortId('t_'),
      kind: 'tool',
      ts: Date.now(),
      name: call.name,
      title,
      hint: call.name === 'bash' ? 'execute' : mcpTool ? 'mcp' : def?.isEdit ? 'edit' : call.name === 'read_file' ? 'read' : call.name === 'glob' || call.name === 'grep' || call.name === 'list_dir' ? 'search' : 'other',
      input: args,
      summary,
      status: 'running'
    };
    this.ctx.emit({ type: 'item.upsert', item: { ...item } });
    const finish = (res: ToolExecResult): ToolExecResult => {
      if (!res.isError && !signal.aborted) {
        const page = res.readCoverage;
        if (page) {
          const previous = this.readVersions.get(page.path);
          const ranges: [number, number][] = previous?.fingerprint === page.fingerprint && previous.total === page.total ? [...previous.ranges] : [];
          ranges.push([page.start, page.end]);
          ranges.sort((a, b) => a[0] - b[0]);
          const merged: [number, number][] = [];
          for (const range of ranges) {
            const last = merged.at(-1);
            if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
            else merged.push([...range]);
          }
          this.readVersions.set(page.path, { fingerprint: page.fingerprint, total: page.total, ranges: merged });
        } else if (res.fileVersion) {
          const version = res.fileVersion;
          this.readVersions.set(version.path, { fingerprint: version.fingerprint, total: version.total, ranges: [[0, version.total]] });
        }
      }
      item.output = res.output;
      item.status = res.isError ? 'error' : 'done';
      item.exitCode = res.exitCode;
      item.changes = res.changes;
      this.ctx.emit({ type: 'item.upsert', item: { ...item } });
      return res;
    };
    const parseError = (args as { __parseError?: unknown }).__parseError;
    if (typeof parseError === 'string') {
      return finish({ output: `Tool-call arguments failed to parse; the tool did not run. Raw arguments: ${truncate(parseError, 500, '…')}`, isError: true });
    }
    if (!def) return finish({ output: `Unknown tool: ${call.name}`, isError: true });

    // Permission gate
    if (def.mutating) {
      const mode: PermissionMode = this.ctx.permissionMode();
      const command = typeof args.command === 'string' ? (args.command as string) : undefined;
      const outsideCwd = def.isEdit && typeof args.path === 'string' && await requiresPathApproval(cwd, args.path);
      // An MCP tool that is not a built-in read-only one follows the tier like a shell command: it
      // asks in Ask and Accept edits and runs in Auto and Full access.
      const verdict = gateAction(mode, { mutating: true, isEdit: def.isEdit, command, outsideWorkspace: outsideCwd, sessionAllowed: this.sessionAllowed.has(call.name) });
      if (verdict === 'deny') {
        item.status = 'declined';
        item.output = PLAN_MODE_DENIAL;
        this.ctx.emit({ type: 'item.upsert', item: { ...item } });
        return { output: PLAN_MODE_DENIAL, isError: true };
      }
      if (verdict === 'ask') {
        let changes;
        try {
          if (call.name === 'write_file') changes = await previewWrite(cwd, args as { path: string; content: string });
          else if (call.name === 'edit_file') changes = (await previewEdit(cwd, args as { path: string; old_string: string; new_string: string; replace_all?: boolean })).changes;
        } catch {
          /* ignore preview failures */
        }
        const decision = await this.ctx.requestApproval({
          kind: command ? 'command' : def.isEdit ? 'file_change' : 'tool',
          title: command ? 'Run command?' : `Allow ${call.name}?`,
          toolName: call.name,
          command,
          cwd,
          input: args,
          changes,
          description: outsideCwd
            ? 'This path is outside the project directory or its physical containment could not be verified.'
            : mcpTool
              ? `Tool "${mcpTool.toolName}" from MCP server "${mcpTool.serverId}". The app cannot inspect what this server does.`
              : undefined,
          toolItemId: item.id,
          options: OPTIONS_ALLOW_DENY
        });
        if (decision.optionId === 'allow_session') this.sessionAllowed.add(call.name);
        else if (decision.optionId !== 'allow') {
          item.status = 'declined';
          item.output = `Declined by user${decision.note ? `: ${decision.note}` : ''}.`;
          this.ctx.emit({ type: 'item.upsert', item: { ...item } });
          return { output: item.output, isError: true };
        }
        if (decision.updatedInput && typeof decision.updatedInput === 'object') Object.assign(args, decision.updatedInput as Record<string, unknown>);
      }
    }

    try {
      if (signal.aborted) return finish({ output: 'Interrupted before execution.', isError: true });
      if (mcpTool) {
        const res = await mcpTool.call(args, signal);
        return finish({ output: res.output, isError: res.isError });
      }
      const version = typeof args.path === 'string' ? this.readVersions.get(fileVersionKey(cwd, args.path)) : undefined;
      const expected = version && version.ranges.length === 1 && version.ranges[0][0] === 0 && version.ranges[0][1] === version.total ? version.fingerprint : undefined;
      switch (call.name) {
        case 'bash':
          return finish(
            await runBash(cwd, String(args.command ?? ''), Number(args.timeout_ms ?? 120_000), signal, (chunk) => {
              const streamed = item.output ?? '';
              if (streamed.length >= MAX_OUTPUT) return;
              const capped = chunk.slice(0, MAX_OUTPUT - streamed.length);
              item.output = streamed + capped;
              this.ctx.emit({ type: 'item.delta', id: item.id, outputDelta: capped });
              if (capped.length < chunk.length) {
                item.output += '\n[output truncated]';
                this.ctx.emit({ type: 'item.delta', id: item.id, outputDelta: '\n[output truncated]' });
              }
            }, this.ctx.sessionId)
          );
        case 'read_file':
          return finish(await readFileTool(cwd, args as { path: string; offset?: number; limit?: number; byte_offset?: number }));
        case 'write_file':
          return finish(await writeFileTool(cwd, args as { path: string; content: string }, expected));
        case 'edit_file':
          return finish(await editFileTool(cwd, args as { path: string; old_string: string; new_string: string; replace_all?: boolean }, expected));
        case 'list_dir':
          return finish(await listDirTool(cwd, args as { path?: string }));
        case 'glob':
          return finish(await globTool(cwd, args as { pattern: string; path?: string }, signal));
        case 'grep':
          return finish(await grepTool(cwd, args as { pattern: string; path?: string; glob?: string; max_results?: number }, signal));
        case 'update_plan': {
          const rawSteps = Array.isArray(args.steps) ? args.steps : [];
          const entries = normalizePlanEntries(rawSteps);
          if (!entries.length || entries.length !== rawSteps.length) {
            return finish({
              output: 'update_plan requires a non-empty steps array where every entry has a non-empty content string and status.',
              isError: true
            });
          }
          const planId = this.currentPlanId ?? (this.currentPlanId = shortId('plan_'));
          this.ctx.emit({ type: 'item.upsert', item: { id: planId, kind: 'plan', ts: Date.now(), entries } });
          const done = entries.filter((e) => e.status === 'completed').length;
          return finish({ output: `Plan updated (${done}/${entries.length} completed).`, isError: false });
        }
        default:
          return finish({ output: `Unknown tool: ${call.name}`, isError: true });
      }
    } catch (e) {
      return finish({ output: `Tool error: ${errorMessage(e)}`, isError: true });
    }
  }

  private async persist(): Promise<void> {
    await this.ctx.writeJson(HISTORY_FILE, { version: 2, messages: this.history, boundaries: this.boundaries } satisfies PersistedHistory);
  }

  /** Appends synthetic error results for tool calls that never received one. Returns true if anything changed. */
  private repairDanglingToolCalls(reason: string): boolean {
    let changed = false;
    for (let i = 0; i < this.history.length; i++) {
      const m = this.history[i];
      if (m.role !== 'assistant' || !m.toolCalls.length) continue;
      const answered = new Set<string>();
      let j = i + 1;
      for (; j < this.history.length && this.history[j].role === 'tool'; j++) answered.add((this.history[j] as { toolCallId: string }).toolCallId);
      const missing = m.toolCalls.filter((tc) => !answered.has(tc.id));
      if (!missing.length) continue;
      this.history.splice(j, 0, ...missing.map((tc) => ({ role: 'tool' as const, toolCallId: tc.id, name: tc.name, content: reason, isError: true })));
      changed = true;
    }
    return changed;
  }

  async interrupt(): Promise<void> {
    this.abort?.abort();
  }

  private reportFastMode(): void {
    const support = fastModeSupport(this.id, this.model ?? undefined, this.ctx.settings().providers);
    this.ctx.updateMeta({ fastModeStatus: !this.fastMode ? { state: 'off' } : support.supported ? { state: 'requested' } : { state: 'unavailable', detail: support.reason } });
  }

  async setFastMode(enabled: boolean): Promise<void> {
    const support = fastModeSupport(this.id, this.model ?? undefined, this.ctx.settings().providers);
    if (enabled && !support.supported) throw new Error(support.reason);
    this.fastMode = enabled;
    this.reportFastMode();
  }

  async setModel(model: ModelRef): Promise<void> {
    this.model = model;
    this.ctx.updateMeta({ activeModel: model });
    this.reportFastMode();
    const current = this.usage.snapshot();
    if (current.contextTokens && current.contextTokens > 0) {
      const provider = this.ctx.settings().providers.find((x) => x.id === model.provider);
      const contextWindow = findContextWindow(model.provider, model.model, provider?.models);
      if (contextWindow && contextWindow !== current.contextWindow) {
        this.usage.setCumulative({ contextWindow });
        this.ctx.emit({ type: 'usage', totals: this.usage.snapshot() });
      }
    }
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    this.effort = effort;
    this.ctx.updateMeta({ activeEffort: effort });
  }

  async setPermissionMode(): Promise<void> {
    /* read live from ctx */
    // Tightening the mode must not keep earlier session-wide grants alive.
    this.sessionAllowed.clear();
  }

  async compact(): Promise<boolean> {
    // Keep the last ~12 messages verbatim (cut only at a user message so tool_use/tool_result pairs stay
    // together) and summarize the rest into a single note.
    if (this.history.length <= 14) return false;
    let cut = this.history.length - 12;
    while (cut > 0 && this.history[cut].role !== 'user') cut--;
    if (cut <= 1) return false;
    const keep = this.history.slice(cut);
    const dropped = this.history.slice(0, cut);
    const summary = dropped
      .map((m) => (m.role === 'user' ? `User: ${truncate(m.text, 300, '…')}` : m.role === 'assistant' ? `Assistant: ${truncate(m.text, 300, '…')}${m.toolCalls.length ? ` [${m.toolCalls.map((t) => t.name).join(', ')}]` : ''}` : `Tool ${m.name}: ${truncate(m.content, 120, '…')}`))
      .join('\n');
    this.history = [{ role: 'user', text: `Context summary of earlier conversation (compacted):\n${summary}` }, { role: 'assistant', text: 'Understood, continuing from the compacted context.', toolCalls: [] }, ...keep];
    await this.persist();
    this.ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'info', text: `Compacted ${dropped.length} earlier messages.` } });
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.readVersions.clear();
    this.abort?.abort();
    const mcp = this.mcp;
    this.mcp = null;
    await mcp?.close();
  }
}
