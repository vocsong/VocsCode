import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { parseQuestionPayload, QUESTION_MARKER, QUESTION_RESPONSE_LIMIT, QUESTION_TOOL } from '../../../resources/pi/question-tool';
import { PI_FAST_MODE_COMMAND, PI_FAST_MODE_MARKER } from '../../../resources/pi/vocs-code-fast-mode';
import { SUBAGENT_CONTROL_COMMAND, SUBAGENT_CONTROL_MARKER, type SubagentControlKind } from '../../../resources/pi/subagent-control';
import { isEffortLevel } from '../../shared/harness-meta';
import type { OngoingItem } from '../../shared/ongoing';
import { questionResponse } from '../../shared/question-response';
import type { EffortLevel, FileChange, ModelInfo, ModelRef, PermissionMode, TranscriptItem, UserInput } from '../../shared/types';
import { mergePiCatalog } from '../models/pi-catalog';
import { findContextWindow, modelsForProvider } from '../models/static-models';
import { LineSplitter, deferred, errorMessage, shortId, truncate, withTimeout, type Deferred } from '../util/async';
import { reportHarnessCommands } from './commands';
import { OPTIONS_ALLOW_DENY } from './permissions';
import { checkMissingPiSessionDir, preparePiLaunch, writePiEffortConfig, writePiPermissionMode } from './pi-launch';
import { listPiModels, PI_ENV_KEYS, piHarnessCommands, piModelToInfo, piThinkingLevel, type PiModel } from './pi-models';
import { piSdkStartupError } from '../pi/sdk-runtime';
import { PI_SUBAGENT_MARKER, PiSubagentTracker, SUBAGENT_TOOLS } from './pi-subagents';
import { PiUsageAndFastMode } from './pi-usage';
import { shutdownChild, spawnTool } from './spawn';
import type { HarnessAdapter, HarnessContext } from './types';

export { listPiModels, PI_ENV_KEYS, piHarnessCommands, piModelToInfo };

export const PI_APPROVAL_MARKER = 'VCODE_APPROVAL::';
const PI_BLOCK_MARKER = 'VCODE_TOOL_BLOCKED::';
const PI_READY_MARKER = 'VCODE_PI_READY::';
const PI_EXTENSION_ERROR_MARKER = 'VCODE_PI_ERROR::';
const PI_TOOL_INPUT_MARKER = 'VCODE_PI_TOOL_INPUT::';

function toolPath(input: Record<string, unknown> | undefined): string | undefined {
  return typeof input?.path === 'string' ? input.path : typeof input?.file_path === 'string' ? input.file_path : undefined;
}

type PiContentBlock = { type: string; id?: string; text?: string; thinking?: string };
type PiTextDelta = 'text_delta' | 'thinking_delta';
type PiAssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type PiSegmentStart = number | { toolId: string; from: number; crossedOpenSlot?: boolean };

function piContentText(content: PiContentBlock[]): string {
  return content.flatMap((block) => block?.type === 'text' && block.text ? [block.text] : []).join('');
}

export class PiAdapter implements HarnessAdapter {
  readonly id = 'pi' as const;
  private child: ChildProcess | null = null;
  private pending = new Map<string, Deferred<unknown>>();
  private _busy = false;
  private currentAssistant: PiAssistantItem | null = null;
  private assistantModel: string | undefined;
  // An unknown tool position is distinct from an indexed boundary with an unfinished prefix.
  private assistantContentStart: PiSegmentStart | undefined;
  private readonly closedSegments: { start: PiSegmentStart; toolId: string; index?: number; openedAt?: number; item: PiAssistantItem | null }[] = [];
  private lengthTail?: { content: PiContentBlock[]; from: number; model?: string };
  private readonly completedBlocks = new Map<number, PiContentBlock>();
  // An indexed delta after an open call belongs to a later row, not currentAssistant.
  private readonly openToolSlots = new Map<number, string | undefined>();
  private readonly heldDeltas = new Map<number, { type: PiTextDelta; delta: string }>();
  private toolItems = new Map<string, Extract<TranscriptItem, { kind: 'tool' }>>();
  private declinedTools = new Set<string>();
  private readonly builderWatches = new Map<string, OngoingItem>();
  private turnStartedAt = 0;
  // null invalidates reply selection until the next admitted turn.
  private goalReply: string | null = '';
  private readonly usage: PiUsageAndFastMode;
  private readonly subagents: PiSubagentTracker;
  /** stopReason/errorMessage of the last assistant message — pi reports turn failures here, not as events. */
  private lastStopReason: string | null = null;
  private lastErrorMessage: string | null = null;
  private models: ModelInfo[] = [];
  /** Context window reported by Pi's `get_state` for the active model, before `listModels()` resolves. */
  private activeModelContextWindow: number | undefined;
  private nextId = 1;
  private exited = false;
  private transportError: Error | null = null;
  private modeFile: string | null = null;
  private extensionNonce = '';
  private extensionCapabilities = new Set<string>();
  /** Desktop Stop/Steer requests awaiting the subagents extension's receipt, by request id. */
  private readonly subagentControls = new Map<string, { runId: string; kind: SubagentControlKind; ack: Deferred<void> }>();
  private extensionFailure: string | null = null;
  private runtimeMode: 'sdk' | 'cli' = 'cli';
  private removePromptFiles?: () => Promise<void>;
  private effortFile: string | null = null;
  private settling = false;
  private turnFinishing: Promise<void> | null = null;
  private statsOverlapped = false;
  private readonly deferredLines: string[] = [];
  /** Keep user input outside Pi's queues: 0.85.1 can consume queued input under an aborted signal. */
  private readonly followUps: UserInput[] = [];
  private inputDispatch: Promise<void> = Promise.resolve();
  private pendingInputs = 0;
  private pendingSteers = 0;
  private inputRevision = 0;
  private runtimeQueued = 0;
  private steeringInterrupt = false;
  private idleReported = true;
  private disposal: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly ctx: HarnessContext) {
    this.usage = new PiUsageAndFastMode(ctx.session().usage, {
      emit: (event) => this.ctx.emit(event),
      updateMeta: (patch) => this.ctx.updateMeta(patch),
      info: (text, level) => this.info(text, level),
      contextWindowFor: (provider, model) => this.resolveContextWindow(provider, model)
    });
    this.subagents = new PiSubagentTracker({
      emit: (event) => this.ctx.emit(event),
      info: (text, level) => this.info(text, level),
      log: (level, message) => this.ctx.log(level, message),
      getModels: () => this.models
    });
  }

  get busy(): boolean {
    return this._busy || this.pendingInputs > 0;
  }

  async start(): Promise<void> {
    if (this.child || this.disposal) throw new Error('The previous Pi process must stop before restart.');
    this.stopping = false;
    return this.startRuntime();
  }

  private async startRuntime(): Promise<void> {
    this.extensionNonce = randomUUID();
    this.extensionCapabilities.clear();
    this.extensionFailure = null;
    this.exited = false;
    this.transportError = null;
    this.subagents.reset();
    if (this.builderWatches.size) {
      this.builderWatches.clear();
      this.ctx.emit({ type: 'ongoing', source: 'builder-watch', items: [] });
    }
    const meta = this.ctx.session();
    this.usage.initLaunch(meta.config.fastMode === true);
    if (!meta.harnessRef.piSessionFile) this.usage.beginProcess();

    const launch = await preparePiLaunch(this.ctx, {
      extensionNonce: this.extensionNonce,
      fastModeRequested: this.usage.requested
    });
    this.modeFile = launch.modeFile;
    this.effortFile = launch.effortFile;

    if (this.stopping) {
      await launch.removePromptFiles?.();
      throw new Error('Pi startup was canceled before launch.');
    }
    this.runtimeMode = launch.mode;
    this.removePromptFiles = launch.removePromptFiles;
    this.ctx.log('info', `spawning Pi (${launch.mode.toUpperCase()} mode) in ${meta.cwd}`);
    let child: ChildProcess;
    try {
      child = spawnTool(launch.command, launch.args, { cwd: meta.cwd, env: launch.env });
    } catch (error) {
      await this.dispose();
      if (launch.mode === 'sdk') throw piSdkStartupError('');
      throw error;
    }
    this.child = child;
    let ready = false;
    let startupErrno: string | undefined;
    const splitter = new LineSplitter((line) => { if (this.child === child) this.handleLine(line); });
    child.stdout?.on('data', (d: Buffer) => splitter.push(d));
    let sdkStderrTail = Buffer.alloc(0);
    const cliStderr = new LineSplitter((line) => this.ctx.log('debug', `[pi] ${line}`));
    child.stderr?.on('data', (d: Buffer) => {
      if (launch.mode === 'cli') cliStderr.push(d);
      else if (!ready) sdkStderrTail = Buffer.concat([sdkStderrTail, d.subarray(-2048)]).subarray(-2048);
    });
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.exited = true;
      this.extensionCapabilities.clear();
      this._busy = false;
      const detail = `pi exited (${code})`;
      this.rejectPending(!ready && launch.mode === 'sdk' ? piSdkStartupError(sdkStderrTail.toString('utf8')) : new Error(detail));
      if (ready && !this.transportError) this.ctx.emit({ type: 'status', status: 'stopped', detail });
    });
    const onTransportError = (e: NodeJS.ErrnoException) => {
      if (this.child !== child || this.exited || this.transportError) return;
      const message = !ready && launch.mode === 'sdk' ? piSdkStartupError('').message
        : `${ready ? 'pi process failed' : 'pi failed to start'}: ${errorMessage(e)}`;
      this.transportError = new Error(message);
      this.extensionCapabilities.clear();
      this._busy = false;
      // Settle RPC before anything can retire the child. During startup the rejected start owns
      // reporting.
      this.rejectPending(this.transportError);
      if (ready) this.ctx.emit({ type: 'error', message, fatal: true });
      else startupErrno = e.code;
    };
    child.on('error', onTransportError);
    // stdin is a separate EventEmitter; a write to a dead pipe (EPIPE) after the child exits
    // would otherwise be an uncaught exception that kills the process.
    child.stdin?.on('error', onTransportError);

    try {
      const state = await withTimeout(this.request<{ model?: PiModel; thinkingLevel?: string; sessionFile?: string }>('get_state'), 60_000, 'pi get_state');
      this.throwTransportError();
      // session_start notifications are emitted before get_state is handled in RPC mode.
      this.assertExtensionsReady();
      if (state.sessionFile) this.ctx.updateRef({ piSessionFile: state.sessionFile });
      if (state.model) {
        this.activeModelContextWindow = typeof state.model.contextWindow === 'number' && Number.isFinite(state.model.contextWindow) && state.model.contextWindow > 0 ? state.model.contextWindow : undefined;
        this.ctx.updateMeta({ activeModel: { provider: state.model.provider, model: state.model.id }, activeEffort: isEffortLevel(state.thinkingLevel) ? state.thinkingLevel : undefined });
      }
      // A resumed session can report a different model than the one on the session config; keep the
      // effort file pointed at whatever pi actually loaded.
      await writePiEffortConfig(this.ctx, this.effortFile, launch.intendedEffort, state.model ? { provider: state.model.provider, model: state.model.id } : meta.config.model);
      this.throwTransportError();
      if (this.child !== child || this.exited || this.stopping) throw new Error('Pi startup was canceled.');
      this.refreshCommands();
    } catch (error) {
      const checkFolder = startupErrno === 'ENOENT' && error === this.transportError;
      await this.dispose();
      if (checkFolder && await checkMissingPiSessionDir(meta.cwd)) {
        throw new Error(`Pi could not start: session folder is missing or not a directory: ${meta.cwd}. Restore the folder or use an existing worktree.`);
      }
      throw error;
    }
    ready = true;
    sdkStderrTail = Buffer.alloc(0);
    this.ctx.emit({ type: 'status', status: 'idle' });
    void this.listModels().then((models) => models.length && this.ctx.emit({ type: 'models', models }));
  }

  private assertExtensionsReady(): void {
    const required = ['approvals', 'tools', 'subagents'];
    if (this.usage.requested) required.push('fast-mode');
    const missing = required.filter((capability) => !this.extensionCapabilities.has(capability));
    if (this.extensionFailure || missing.length) {
      const detail = this.extensionFailure
        ? (this.runtimeMode === 'cli' ? this.extensionFailure : 'A required extension failed.')
        : `Missing readiness: ${missing.join(', ')}.`;
      throw new Error(`Incompatible Pi runtime: Vocs Code requires working approvals and tool compatibility extensions. ${detail} Check the Pi profile and installation in Settings → Harnesses; no prompt was sent.`);
    }
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.usage.rejectFastModeChange(error);
    for (const control of this.subagentControls.values()) control.ack.reject(error);
    this.subagentControls.clear();
  }

  private throwTransportError(): void {
    if (this.transportError) throw this.transportError;
  }

  private write(cmd: Record<string, unknown>): void {
    this.throwTransportError();
    if (!this.child?.stdin?.writable || this.exited || this.stopping) throw new Error('pi process is not running');
    this.child.stdin.write(JSON.stringify(cmd) + '\n');
  }

  private request<T = unknown>(type: string, extra: Record<string, unknown> = {}): Promise<T> {
    const id = `r${this.nextId++}`;
    const d = deferred<unknown>();
    this.pending.set(id, d);
    try {
      this.write({ id, type, ...extra });
    } catch (e) {
      this.pending.delete(id);
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    return d.promise as Promise<T>;
  }

  private handleLine(line: string): void {
    if (this.transportError) return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (this.runtimeMode === 'cli') this.ctx.log('debug', `[pi stdout] ${line}`);
      return;
    }
    const type = ev.type as string;
    if (type === 'response') {
      const id = ev.id as string | undefined;
      const d = id ? this.pending.get(id) : undefined;
      if (d && id) {
        this.pending.delete(id);
        if (ev.success) d.resolve(ev.data);
        else d.reject(new Error(formatEventValue(ev.error ?? `${formatEventValue(ev.command)} failed`)));
      } else if (ev.success === false) this.ctx.log('warn', `[pi] ${formatEventValue(ev.command)}: ${formatEventValue(ev.error)}`);
      return;
    }
    if (this.stopping) return;
    // A new extension-started run can arrive while the old run's stats are in flight. Do not
    // mix its usage/stop reason into the old turn or let old bookkeeping publish a stale idle.
    const customMessage = (type === 'message_start' || type === 'message_end') && (ev.message as { role?: string } | undefined)?.role === 'custom';
    // Out-of-band child completions still belong to the pending accounting report.
    if (this.turnFinishing && type !== 'extension_ui_request' && type !== 'queue_update' && !customMessage) {
      if (type === 'agent_start' || type === 'message_start' || type === 'message_update') this.statsOverlapped = true;
      this.deferredLines.push(line);
      return;
    }
    switch (type) {
      case 'agent_start':
        this.settling = false;
        this.idleReported = false;
        this._busy = true;
        this.subagents.clearWakeup();
        if (!this.turnStartedAt) {
          this.goalReply = '';
          this.usage.beginTurn();
        }
        this.turnStartedAt = this.turnStartedAt || Date.now();
        this.ctx.emit({ type: 'status', status: 'running' });
        return;
      case 'agent_end':
        // This is only a low-level run boundary. Retry, compaction or extension work may follow.
        return;
      case 'agent_settled': {
        if (this.settling) return;
        this.settling = true;
        // Install the barrier before finalization can emit an event and re-enter the adapter.
        const settlement = deferred<void>();
        const finishing = settlement.promise;
        this.turnFinishing = finishing;
        void this.finishTurn().then(settlement.resolve, settlement.reject);
        void finishing.finally(() => {
          if (this.turnFinishing !== finishing) return;
          this.turnFinishing = null;
          // After the turn's own stats request, never alongside it.
          this.refreshCommands();
          for (const deferredLine of this.deferredLines.splice(0)) this.handleLine(deferredLine);
          this.advanceInputs();
        }).catch((error) => this.ctx.log('warn', `Pi turn finalization failed: ${errorMessage(error)}`));
        return;
      }
      case 'turn_start':
      case 'turn_end':
        return;
      case 'message_start': {
        const msg = ev.message as { role?: string; provider?: string; model?: string };
        if (msg?.role === 'assistant') {
          this.usage.onAssistantStart(msg.provider, msg.model);
          this.settleAssistant();
          this.assistantModel = msg.model;
          this.clearContentBlocks();
          this.assistantContentStart = 0;
        }
        return;
      }
      case 'message_update': {
        // The RPC stream carries the provider's latest usage alongside each content delta. Turn it
        // into a per-message delta so the session totals can move while the model is still working.
        this.usage.reportUsage(ev.usage);
        const ame = ev.assistantMessageEvent as { type: string; id?: string; partial?: { content?: PiContentBlock[] }; delta?: string; content?: string; contentIndex?: number; toolCall?: { id: string; name: string; arguments: Record<string, unknown> } } | undefined;
        if (!ame) return;
        // Pi 0.87's JSON RPC serializer omits message_update.message in both lanes. Keep the
        // indexed end events so we can settle completed blocks even on that compact wire.
        const cursor = this.assistantContentStart;
        if (cursor === undefined) return;
        const { contentIndex: index } = ame;
        const from = typeof cursor === 'number' ? cursor : cursor.from;
        const settledBlock = index !== undefined && index >= 0 && index < from;
        if ((ame.type === 'text_delta' || ame.type === 'thinking_delta') && ame.delta && !settledBlock) {
          if (index !== undefined && Number.isSafeInteger(index) && index >= from &&
            ((typeof cursor !== 'number' && cursor.crossedOpenSlot) ||
              index >= this.assistantDeltaLimit(from) || this.heldDeltas.has(index))) {
            const held = this.heldDeltas.get(index);
            this.heldDeltas.set(index, { type: ame.type, delta: (held?.type === ame.type ? held.delta : '') + ame.delta });
          } else this.streamAssistantDelta(ame.type, ame.delta);
        } else if ((ame.type === 'toolcall_start' || ame.type === 'toolcall_delta') &&
          index !== undefined && Number.isSafeInteger(index) && index >= from) {
          const msg = ev.message as { role?: string; content?: PiContentBlock[] } | undefined;
          const content = msg?.role === 'assistant' && Array.isArray(msg.content) ? msg.content : ame.partial?.content;
          const block = content?.[index];
          const id = ame.id || block?.id || undefined;
          const openId = this.openToolSlots.get(index);
          if ((ame.type === 'toolcall_start' || this.openToolSlots.has(index)) && !openId &&
            (!content || (block?.type === 'toolCall' && (block.id || undefined) === id)) &&
            (!id || !this.toolItems.has(id))) this.openToolSlots.set(index, id);
        } else if ((ame.type === 'text_end' || ame.type === 'thinking_end') &&
          index !== undefined && Number.isSafeInteger(index) && index >= from && typeof ame.content === 'string') {
          this.completedBlocks.set(index, ame.type === 'text_end'
            ? { type: 'text', text: ame.content }
            : { type: 'thinking', thinking: ame.content });
        } else if (ame.type === 'toolcall_end' && ame.toolCall) {
          const msg = ev.message as { role?: string; content?: PiContentBlock[] } | undefined;
          const content = msg?.role === 'assistant' && Array.isArray(msg.content) ? msg.content : undefined;
          this.startTool(ame.toolCall.id, ame.toolCall.name, ame.toolCall.arguments, { content, index: ame.contentIndex });
        }
        return;
      }
      case 'message_end': {
        const msg = ev.message as { role?: string; customType?: string; details?: unknown; display?: boolean; content?: string | PiContentBlock[]; model?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } };
        if (msg?.role === 'custom') {
          // pi-subagents reports each finished background run as a custom message; without this the
          // run's spend and tool uses were dropped on the floor.
          if (msg.customType === 'subagent-notification') this.subagents.handleSubagentNotification(msg.details);
          if (msg.customType === 'builder-wake' && msg.display && typeof msg.content === 'string') this.info(msg.content);
          return;
        }
        if (msg?.role === 'assistant') {
          this.usage.onAssistantEnd(msg.usage);
          this.lastStopReason = msg.stopReason ?? null;
          this.lastErrorMessage = msg.errorMessage ?? null;
          if (this.assistantContentStart !== undefined) {
            this.finishAssistantMessage(this.assistantContentStart, Array.isArray(msg.content) ? msg.content : [], msg.model, msg.stopReason);
          }
          if (msg.stopReason === 'aborted' && this.goalReply !== null) this.goalReply = '';
        }
        return;
      }
      case 'tool_execution_start': {
        const e = ev as { toolCallId: string; toolName: string; args: Record<string, unknown> };
        this.startTool(e.toolCallId, e.toolName, e.args);
        this.releaseLengthTail(e.toolCallId);
        return;
      }
      case 'tool_execution_update': {
        const e = ev as { toolCallId: string; partialResult?: { content?: { type: string; text?: string }[] } };
        const item = this.toolItems.get(e.toolCallId);
        if (item && e.partialResult?.content) {
          const text = e.partialResult.content.map((c) => c.text ?? '').join('');
          if (text.length > (item.output ?? '').length) {
            const delta = text.slice((item.output ?? '').length);
            item.output = text;
            this.ctx.emit({ type: 'item.delta', id: item.id, outputDelta: delta });
          }
        }
        return;
      }
      case 'tool_execution_end': {
        const e = ev as { toolCallId: string; toolName: string; result?: { content?: { type: string; text?: string }[]; details?: Record<string, unknown> }; isError: boolean };
        const item = this.toolItems.get(e.toolCallId);
        if (!item || item.status !== 'running') return;
        const declined = this.declinedTools.delete(e.toolCallId);
        const text = (e.result?.content ?? []).map((c) => (c.type === 'text' ? c.text ?? '' : '[image]')).join('\n');
        item.output = truncate(text, 40_000);
        item.status = e.isError ? declined ? 'declined' : 'error' : 'done';
        const details = e.result?.details;
        if (!e.isError && details && typeof details.diff === 'string') {
          const file = toolPath(item.input as Record<string, unknown>) ?? item.summary ?? '';
          const changes: FileChange[] = [{ path: file, kind: 'update', diff: details.diff }];
          item.changes = changes;
        } else if (!e.isError && item.name === 'write') {
          item.changes = [{ path: toolPath(item.input as Record<string, unknown>) ?? '', kind: 'update' }];
        }
        if (typeof details?.exitCode === 'number') item.exitCode = details.exitCode;
        // Our subagent tools report the run id on the result, which is what the panel links on.
        if (SUBAGENT_TOOLS.has(e.toolName) && typeof details?.runId === 'string') item.runId = details.runId;
        if (e.toolName === 'Agent' || e.toolName === 'get_subagent_result') this.subagents.captureSubagentResult(details);
        this.ctx.emit({ type: 'item.upsert', item: { ...item } });
        return;
      }
      case 'extension_ui_request':
        void this.handleUiRequest(ev as { id: string; method: string; title?: string; message?: string; options?: string[]; notifyType?: string; statusKey?: unknown; statusText?: unknown });
        return;
      case 'queue_update': {
        const e = ev as { steering?: unknown[]; followUp?: unknown[] };
        this.runtimeQueued = (e.steering?.length ?? 0) + (e.followUp?.length ?? 0);
        this.updateQueued();
        return;
      }
      case 'compaction_start':
        this.info('Compacting context…');
        return;
      case 'compaction_end': {
        const e = ev as { aborted?: boolean; errorMessage?: string; result?: { tokensBefore?: number; estimatedTokensAfter?: number } };
        if (e.aborted) this.info('Compaction aborted.');
        else if (e.errorMessage) this.info(e.errorMessage, 'error');
        else {
          this.usage.reportCompaction(e.result?.estimatedTokensAfter);
          this.info(`Context compacted${e.result ? ` (${e.result.tokensBefore} → ~${e.result.estimatedTokensAfter} tokens)` : ''}.`);
        }
        return;
      }
      case 'auto_retry_start': {
        const e = ev as { attempt: number; maxAttempts: number; errorMessage: string };
        this.info(`Retrying (${e.attempt}/${e.maxAttempts}): ${e.errorMessage}`, 'warn');
        return;
      }
      case 'extension_error': {
        const e = ev as { extensionPath?: string; error?: string };
        if (e.extensionPath === `command:${PI_FAST_MODE_COMMAND}` || e.extensionPath && /vocs-code-fast-mode\.[cm]?[jt]s$/.test(e.extensionPath)) {
          this.usage.onFastModeExtensionError(e.error);
        }
        if (!e.extensionPath || /vocs-code-(?:tools|approvals|subagents|mcp)\.[cm]?[jt]s$/.test(e.extensionPath)) {
          this.extensionFailure = e.error ?? 'Required Pi extension failed.';
          this.extensionCapabilities.clear();
        }
        this.info(`Extension error (${e.extensionPath}): ${e.error}`, 'error');
        return;
      }
      default:
        return;
    }
  }

  private newAssistant(): PiAssistantItem {
    return { id: shortId('a_'), kind: 'assistant', ts: Date.now(), text: '', thinking: '', streaming: true, model: this.assistantModel };
  }

  private ensureAssistant(): PiAssistantItem {
    if (!this.currentAssistant) {
      this.currentAssistant = this.newAssistant();
      this.ctx.emit({ type: 'item.upsert', item: { ...this.currentAssistant } });
    }
    return this.currentAssistant;
  }

  private streamAssistantDelta(type: PiTextDelta, delta: string): void {
    const item = this.ensureAssistant();
    if (type === 'text_delta') {
      item.text += delta;
      this.ctx.emit({ type: 'item.delta', id: item.id, textDelta: delta });
    } else {
      item.thinking = (item.thinking ?? '') + delta;
      this.ctx.emit({ type: 'item.delta', id: item.id, thinkingDelta: delta });
    }
  }

  private firstOpenToolSlot(exceptId?: string, exceptIndex?: number): number {
    let first = Infinity;
    for (const [index, id] of this.openToolSlots) {
      if (exceptId !== undefined && (id === exceptId || (id === undefined && index === exceptIndex))) continue;
      first = Math.min(first, index);
    }
    return first;
  }

  private assistantDeltaLimit(from: number): number {
    let limit = this.firstOpenToolSlot();
    for (const { index } of this.closedSegments) {
      if (index !== undefined && index >= from) limit = Math.min(limit, index);
    }
    return limit;
  }

  private releaseHeldDeltas(start: number, limit = this.assistantDeltaLimit(start)): string {
    let text = '';
    for (const [index, { type, delta }] of [...this.heldDeltas].sort(([a], [b]) => a - b)) {
      if (index < limit) {
        this.heldDeltas.delete(index);
        if (index >= start) {
          this.streamAssistantDelta(type, delta);
          if (type === 'text_delta') text += delta;
        }
      }
    }
    return text;
  }

  private clearContentBlocks(): void {
    this.openToolSlots.clear();
    this.heldDeltas.clear();
    this.completedBlocks.clear();
    this.closedSegments.length = 0;
    this.lengthTail = undefined;
    this.assistantContentStart = undefined;
  }

  private settleAssistant(): void {
    const item = this.currentAssistant;
    if (!item) return;
    this.currentAssistant = null;
    this.rememberGoalReply(item.text);
    this.ctx.emit({ type: 'item.upsert', item: { ...item, streaming: false } });
  }

  private rememberGoalReply(text: string | undefined): void {
    if (text && this.goalReply !== null) this.goalReply = text;
  }

  private assistantStartIn(cursor: PiSegmentStart, content: PiContentBlock[], before = content.length): number | undefined {
    if (typeof cursor === 'number') return cursor;
    const index = content.findIndex((block, i) => i >= cursor.from && i < before &&
      block?.type === 'toolCall' && block.id === cursor.toolId);
    return index < 0 ? undefined : index + 1;
  }

  private completedContent(start: number, end = Infinity): PiContentBlock[] {
    return [...this.completedBlocks].filter(([index]) => index >= start && index < end)
      .sort(([a], [b]) => a - b).map(([, block]) => block);
  }

  private settleAssistantContent(content: PiContentBlock[], model?: string, row = this.currentAssistant, text = piContentText(content)): PiAssistantItem | null {
    const thinking = content.flatMap((block) => block?.type === 'thinking' && block.thinking ? [block.thinking] : []).join('\n');
    const item = row ?? (text || thinking ? this.newAssistant() : null);
    if (!item) return null;
    const next = { ...item, text: text || item.text, thinking: thinking || item.thinking, model: model ?? item.model, streaming: false };
    if (row && row === this.currentAssistant) this.currentAssistant = null;
    if (item.streaming || next.text !== item.text || next.thinking !== item.thinking || next.model !== item.model) {
      this.ctx.emit({ type: 'item.upsert', item: next });
    }
    return next;
  }

  private finishAssistantMessage(cursor: PiSegmentStart, content: PiContentBlock[], model?: string, stopReason?: string): void {
    // Verify fallbacks by ID, and never restore content across a call without a published row.
    for (const [index, id] of this.openToolSlots) {
      const block = content[index];
      if (block?.type !== 'toolCall' || !block.id || !this.toolItems.has(block.id)) continue;
      // An indexed close already identifies its own slot; a shifted tool cannot
      // resolve an unrelated anonymous call that occupies the new index.
      if (id === block.id || (!id && this.closedSegments.some((closed) => closed.toolId === block.id && closed.index === undefined))) {
        this.openToolSlots.delete(index);
      }
    }
    const pending = content.findIndex((block) => block?.type === 'toolCall' && (!block.id || !this.toolItems.has(block.id)));
    const updateLimit = this.firstOpenToolSlot();
    const snapshotLimit = pending < 0 ? Infinity : pending;
    const positions = new Map<string, number>();
    const segmentEnds = new Map<number, number>();
    let segmentStart = 0;
    for (const [index, block] of content.entries()) {
      if (block?.type !== 'toolCall') continue;
      if (block.id) positions.set(block.id, index);
      segmentEnds.set(segmentStart, index);
      segmentStart = index + 1;
    }
    segmentEnds.set(segmentStart, content.length);
    const updateFrom = typeof cursor === 'number' ? cursor : undefined;
    const lastTool = this.closedSegments.at(-1);
    const lastPosition = lastTool && positions.get(lastTool.toolId);
    // A snapshot ID proves a source position, not an update slot.
    const from = lastPosition === undefined ? this.assistantStartIn(cursor, content) : lastPosition + 1;
    const shifted = from !== updateFrom;
    // An open call can be absent from a partial closing snapshot. When coordinates moved,
    // only reuse the update cache for text beyond the last anchored tool, not snapshot prose.
    const omittedOpen = [...this.openToolSlots.values()].some((id) => !id || !positions.has(id));
    let limit = Math.min(updateLimit, snapshotLimit);
    if (shifted && from !== undefined && updateFrom !== undefined) {
      limit = omittedOpen ? Math.min(snapshotLimit, updateLimit < updateFrom ? 0 : from) : snapshotLimit;
    }

    // Correct existing rows in place. New rows share this final boundary, so defer
    // their first upserts until all recoverable segments can be emitted in source order.
    const owned = new Set<number>();
    // A correction preserves the transcript position, but the source slot determines answer recency.
    let latestSlot = -1;
    let latestText: string | undefined;
    const consider = (slot: number, text: string | undefined) => {
      if (slot >= latestSlot && text) {
        latestSlot = slot;
        latestText = text;
      }
    };
    const recovered = new Map<number, () => string | undefined>();
    for (const { start, toolId, item } of this.closedSegments) {
      const to = positions.get(toolId);
      if (to === undefined) {
        // An empty snapshot can omit already-published prefixes, but the open-tool barrier still applies.
        const from = typeof start === 'number' ? start : start.from;
        if (!content.length && from < limit) consider(from, item?.text);
        continue;
      }
      const from = this.assistantStartIn(start, content, to);
      const segmentEnd = from === undefined ? undefined : segmentEnds.get(from);
      if (from !== undefined && segmentEnd !== undefined && from < to && from < limit && !owned.has(from)) {
        const blocks = content.slice(from, Math.min(segmentEnd, limit));
        if (item) consider(from, this.settleAssistantContent(blocks, undefined, item)?.text);
        else recovered.set(from, () => this.settleAssistantContent(blocks, undefined, null)?.text);
        owned.add(from);
      }
    }
    // An unindexed close cannot place the tail before an omitted open slot.
    // Keep the existing prefix bound; only the snapshot tail has lost its anchor.
    const sourceTailLimit = omittedOpen && updateFrom === undefined ? Math.min(limit, from ?? Infinity) : limit;
    const tailLimit = from === undefined ? sourceTailLimit : Math.min(sourceTailLimit, segmentEnds.get(from) ?? sourceTailLimit);
    // Cache keys use update coordinates. An omitted update tool cannot establish
    // where a different, snapshot-only tool belongs in those coordinates.
    const pendingId = pending < 0 ? undefined : content[pending]?.id;
    const pendingInUpdates = pendingId
      ? [...this.openToolSlots].find(([, id]) => id === pendingId)?.[0]
      : undefined;
    const shiftedCacheLimit = pending < 0 || pendingInUpdates !== undefined
      ? Math.min(updateLimit, pendingInUpdates ?? Infinity)
      : 0;
    const tailUpdateInterval = (sourceStart: number, hasSource: boolean) => {
      // Match both ends in update coordinates. A close without an index may
      // still have a known start slot from the same tool's opening update.
      const start = updateFrom ?? (lastTool?.openedAt !== undefined ? lastTool.openedAt + 1 : undefined);
      const nextTool = content[segmentEnds.get(sourceStart) ?? content.length];
      if (start !== undefined && lastPosition !== undefined && nextTool?.id &&
          pendingInUpdates !== undefined && sourceStart <= snapshotLimit) {
        const next = nextTool.id === pendingId ? pendingInUpdates :
          this.closedSegments.find(({ toolId }) => toolId === nextTool.id)?.index;
        if (next !== undefined) {
          const end = Math.min(next, pendingInUpdates, this.assistantDeltaLimit(start));
          if (start < end) return { start, end, completedEnd: end };
        }
      }
      // Keep the existing empty-slice recovery; a forward snapshot match is
      // sufficient here only when there is no unresolved barrier.
      const fallback = updateFrom ?? (limit === Infinity ? this.assistantStartIn(cursor, content) : undefined);
      if (hasSource || fallback === undefined || (sourceStart !== fallback &&
          !(fallback < shiftedCacheLimit && sourceStart <= snapshotLimit && (omittedOpen || sourceStart === content.length)))) return;
      const end = Math.min(sourceStart === fallback ? limit : shiftedCacheLimit, this.assistantDeltaLimit(fallback));
      return { start: fallback, end, completedEnd: content.length && sourceStart === fallback ? tailLimit : end };
    };
    const settleTail = () => {
      const anchored = from !== undefined && !owned.has(from);
      let tail = anchored ? content.slice(from, tailLimit) : [];
      let text = piContentText(tail);
      let releasedText = '';
      const interval = anchored && !text ? tailUpdateInterval(from, tail.length > 0) : undefined;
      if (interval) {
        // This can allocate a row, so release deltas at the tail's turn in the ordered pass.
        releasedText = this.releaseHeldDeltas(interval.start, interval.end);
        const completed = this.completedContent(interval.start, interval.completedEnd);
        text = piContentText(completed);
        if (!tail.length) tail = completed;
      }
      const item = this.settleAssistantContent(tail, model, this.currentAssistant, text);
      // Retaining a streamed row for presentation does not prove its prose belongs
      // before a tool in different coordinates. Only bounded source/update text does.
      if (anchored && (text || releasedText)) return text || releasedText;
      if (anchored && (shifted ? limit === Infinity : from < limit)) return item?.text;
      if (from === undefined && typeof cursor !== 'number' && !cursor.crossedOpenSlot && limit === Infinity) return item?.text;
      return undefined;
    };
    if (this.currentAssistant) consider(from ?? (typeof cursor === 'number' ? cursor : cursor.from), settleTail());
    else if (from !== undefined && !owned.has(from)) recovered.set(from, settleTail);
    // Out-of-order tool ends can leave segments without an owner. Recover them only
    // when all closed boundaries are verified, without moving published tool rows.
    if (from !== undefined && this.closedSegments.every(({ toolId }) => positions.has(toolId))) {
      for (const [start, end] of segmentEnds) {
        if (start !== from && start < limit && !owned.has(start)) {
          recovered.set(start, () => this.settleAssistantContent(content.slice(start, Math.min(end, limit)), model, null)?.text);
        }
      }
    }
    for (const [slot, settle] of [...recovered].sort(([a], [b]) => a - b)) {
      consider(slot, settle());
    }
    // Failed messages still belong in the transcript, but a retry stays in this turn.
    // Do not replace the last eligible Goal reply with content from the failed attempt.
    if (stopReason !== 'error' && stopReason !== 'aborted') this.rememberGoalReply(latestText);
    this.clearContentBlocks();
    this.assistantModel = undefined;
    // Pi reports length before emitting the failed call's execution events. Wait for the real
    // row; aborted/error messages never keep content for a later execution event.
    if (stopReason === 'length' && pending >= 0 && pending === limit && from !== undefined) {
      this.lengthTail = { content, from: pending, model };
    }
  }

  private releaseLengthTail(id: string): void {
    const tail = this.lengthTail;
    if (!tail || !tail.content.some((block, index) => index >= tail.from && block?.type === 'toolCall' && block.id === id)) return;
    // Each segment waits for its preceding tool. A late tool cannot move ahead of any row
    // already published, so newly available prose is appended at the first safe point.
    while (tail.from < tail.content.length) {
      const tool = tail.content[tail.from];
      if (!tool?.id || !this.toolItems.has(tool.id)) return;
      const next = tail.content.findIndex((block, index) => index > tail.from && block?.type === 'toolCall');
      const item = this.settleAssistantContent(tail.content.slice(tail.from + 1, next < 0 ? undefined : next), tail.model);
      this.rememberGoalReply(item?.text);
      tail.from = next < 0 ? tail.content.length : next;
    }
    this.lengthTail = undefined;
  }

  private startTool(id: string, name: string, args: Record<string, unknown>, boundary?: { content: PiContentBlock[] | undefined; index: number | undefined }): void {
    if (this.toolItems.has(id)) return;
    const cursor = this.assistantContentStart;
    if (cursor !== undefined) {
      // Finalize before the tool's first append so live and replay order agree. An execution-start
      // fallback has no snapshot; don't guess from message_end unless it locates this tool by ID.
      const from = typeof cursor === 'number' ? cursor : cursor.from;
      const { content, index } = boundary ?? {};
      const block = index === undefined ? undefined : content?.[index];
      const openId = index === undefined ? undefined : this.openToolSlots.get(index);
      const slot = index !== undefined && Number.isSafeInteger(index) && index >= from &&
        (!openId || openId === id) && (!content || (block?.type === 'toolCall' && block.id === id)) ? index : undefined;
      const firstOpen = this.firstOpenToolSlot(id, index);
      const cut = slot !== undefined && slot < firstOpen ? slot : undefined;
      let prefix: PiContentBlock[] | undefined;
      if (cut !== undefined && cut <= this.assistantDeltaLimit(from)) {
        if (content) {
          const start = this.assistantStartIn(cursor, content, cut);
          if (start !== undefined) prefix = content.slice(start, cut);
        } else if (typeof cursor === 'number') {
          // Compact updates can prove prefix values only when every preceding slot closed.
          const completed = this.completedContent(cursor, cut);
          if (completed.length === cut - cursor) prefix = completed;
        }
      }
      const item = this.settleAssistantContent(prefix ?? []);
      const openedAt = index === undefined ? [...this.openToolSlots].find(([, openId]) => openId === id)?.[0] : undefined;
      this.closedSegments.push({ start: cursor, toolId: id, index: slot, openedAt, item });
      // An indexed end verifies the slot even if preceding text has not finalized yet.
      if (cut !== undefined) {
        this.assistantContentStart = cut + 1;
        for (const key of this.completedBlocks.keys()) if (key <= cut) this.completedBlocks.delete(key);
      } else {
        this.assistantContentStart = { toolId: id, from, crossedOpenSlot: slot !== undefined && slot > firstOpen };
      }
    }
    const hint = name === 'bash' || name === 'powershell' ? 'execute' : name === 'edit' || name === 'write' ? 'edit' : name === 'read' ? 'read' : name === 'grep' || name === 'find' || name === 'rg' || name === 'glob' || name === 'ls' ? 'search' : SUBAGENT_TOOLS.has(name) ? 'agent' : 'other';
    const summary =
      typeof args?.command === 'string' ? (args.command as string) : typeof args?.description === 'string' ? (args.description as string) : toolPath(args) !== undefined ? toolPath(args) : typeof args?.pattern === 'string' ? (args.pattern as string) : truncate(JSON.stringify(args ?? {}), 200, '…');
    const item: Extract<TranscriptItem, { kind: 'tool' }> = { id, kind: 'tool', ts: Date.now(), name, hint, input: args, summary, status: 'running' };
    this.toolItems.set(id, item);
    this.ctx.emit({ type: 'item.upsert', item });
    for (const [index, openId] of this.openToolSlots) {
      if (openId === id || (openId === undefined && index === boundary?.index)) this.openToolSlots.delete(index);
    }
    if (typeof this.assistantContentStart === 'number') this.releaseHeldDeltas(this.assistantContentStart);
  }

  private handleSubagentEvent(raw: string): void {
    this.subagents.handleSubagentEvent(raw, this.extensionNonce);
  }

  private async handleUiRequest(req: { id: string; method: string; title?: string; message?: string; options?: string[]; notifyType?: string; statusKey?: unknown; statusText?: unknown }): Promise<void> {
    const respond = (payload: Record<string, unknown>) => {
      try {
        this.write({ type: 'extension_ui_response', id: req.id, ...payload });
      } catch {
        /* process gone */
      }
    };
    // A dialog emitted by the retiring run must not wedge cancellation or acquire a new grant.
    if ((this.steeringInterrupt || this.pendingSteers > 0) && ['select', 'confirm', 'input', 'editor'].includes(req.method)) {
      respond({ cancelled: true });
      return;
    }
    switch (req.method) {
      case 'select': {
        const title = req.title ?? '';
        if (title.startsWith(QUESTION_MARKER)) {
          try {
            const question = parseQuestionPayload(title.slice(QUESTION_MARKER.length), this.extensionNonce);
            const decision = await this.ctx.requestApproval({
              kind: 'question', title: 'Pi has a question', toolName: QUESTION_TOOL, toolItemId: question.toolCallId,
              supportsQuestionComment: true, maxQuestionResponseLength: QUESTION_RESPONSE_LIMIT,
              options: [{ id: 'allow', label: 'Answer', kind: 'allow' }, { id: 'deny', label: 'Skip', kind: 'deny' }],
              questions: [{ id: 'answer', header: question.header, question: question.question, options: question.options, allowOther: question.allowOther }],
            });
            respond({ value: JSON.stringify(questionResponse(decision, 'answer')) });
          } catch {
            // Malformed/stale dialogs and an interrupted host request must always unblock Pi,
            // without turning model text or a missing response into a fabricated user answer.
            this.ctx.log('warn', 'pi: structured question was invalid or interrupted');
            respond({ cancelled: true });
          }
          return;
        }
        if (title.startsWith(PI_APPROVAL_MARKER)) {
          let payload: { tool: string; toolCallId?: string; input: Record<string, unknown>; summary?: string; runId?: unknown } = { tool: 'tool', input: {} };
          try {
            payload = JSON.parse(title.slice(PI_APPROVAL_MARKER.length));
          } catch {
            /* keep default */
          }
          const command = typeof payload.input?.command === 'string' ? (payload.input.command as string) : undefined;
          const isEdit = payload.tool === 'edit' || payload.tool === 'write';
          const decision = await this.ctx.requestApproval({
            kind: command ? 'command' : isEdit ? 'file_change' : 'tool',
            title: command ? 'pi wants to run a command' : `pi wants to use ${payload.tool}`,
            toolName: payload.tool,
            toolItemId: payload.toolCallId,
            command,
            cwd: this.ctx.session().cwd,
            input: payload.input,
            description: payload.summary,
            changes: isEdit ? [{ path: toolPath(payload.input) ?? '', kind: 'update' }] : undefined,
            options: OPTIONS_ALLOW_DENY,
            ...(typeof payload.runId === 'string' && payload.runId ? { subagentRunId: payload.runId } : {})
          });
          const map: Record<string, string> = { allow: 'Allow once', allow_session: 'Allow for session', deny: 'Deny' };
          const value = map[decision.optionId] ?? 'Deny';
          if (value === 'Deny') this.markToolDeclined(payload.toolCallId, payload.tool);
          respond({ value });
          return;
        }
        const decision = await this.ctx.requestApproval({
          kind: 'question',
          title: title || 'pi asks',
          supportsQuestionComment: false,
          options: [
            { id: 'allow', label: 'Choose', kind: 'allow' },
            { id: 'deny', label: 'Cancel', kind: 'cancel' }
          ],
          questions: [{ id: 'choice', question: title || 'Select an option', options: (req.options ?? []).map((o) => ({ label: o })) }]
        });
        if (decision.optionId === 'allow' && decision.answers?.choice) respond({ value: decision.answers.choice });
        else respond({ cancelled: true });
        return;
      }
      case 'confirm': {
        const decision = await this.ctx.requestApproval({
          kind: 'permission',
          title: req.title ?? 'Confirm',
          description: req.message,
          options: [
            { id: 'allow', label: 'Yes', kind: 'allow' },
            { id: 'deny', label: 'No', kind: 'deny' }
          ]
        });
        respond({ confirmed: decision.optionId === 'allow' });
        return;
      }
      case 'input':
      case 'editor': {
        const decision = await this.ctx.requestApproval({
          kind: 'question',
          title: req.title ?? 'Input requested',
          supportsQuestionComment: false,
          options: [
            { id: 'allow', label: 'Submit', kind: 'allow' },
            { id: 'deny', label: 'Cancel', kind: 'cancel' }
          ],
          questions: [{ id: 'value', question: req.title ?? 'Enter a value', allowOther: true }]
        });
        if (decision.optionId === 'allow') respond({ value: decision.answers?.value ?? '' });
        else respond({ cancelled: true });
        return;
      }
      case 'notify':
        if (req.message && this.handleExtensionNotification(req.message)) return;
        if (req.message?.startsWith(PI_BLOCK_MARKER)) {
          try {
            const block = JSON.parse(req.message.slice(PI_BLOCK_MARKER.length)) as { toolCallId?: unknown; toolName?: unknown };
            this.markToolDeclined(block.toolCallId, block.toolName);
          } catch {
            this.ctx.log('warn', 'pi: malformed tool-block notification');
          }
          return;
        }
        if (req.message) this.info(req.message, req.notifyType === 'error' ? 'error' : req.notifyType === 'warning' ? 'warn' : 'info');
        return;
      case 'setStatus': {
        const { statusKey: id, statusText: label } = req;
        if (typeof id !== 'string' || !/^vocs-builder-watch:[1-9]\d{0,15}$/.test(id)) return;
        if (label === undefined) {
          if (!this.builderWatches.delete(id)) return;
        } else {
          if (typeof label !== 'string' || !/^Watching builder run [a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(label)) return;
          if (this.builderWatches.get(id)?.label === label) return;
          this.builderWatches.set(id, { id, kind: 'task', label, startedAt: Date.now() });
        }
        this.ctx.emit({ type: 'ongoing', source: 'builder-watch', items: [...this.builderWatches.values()] });
        return;
      }
      default:
        return; // Other extension UI state is TUI-only
    }
  }

  private handleExtensionNotification(message: string): boolean {
    if (message.startsWith(PI_SUBAGENT_MARKER)) {
      this.handleSubagentEvent(message.slice(PI_SUBAGENT_MARKER.length));
      return true;
    }
    const marker = [PI_READY_MARKER, PI_EXTENSION_ERROR_MARKER, PI_TOOL_INPUT_MARKER, PI_FAST_MODE_MARKER, SUBAGENT_CONTROL_MARKER].find((prefix) => message.startsWith(prefix));
    if (!marker) return false;
    try {
      const payload = JSON.parse(message.slice(marker.length)) as Record<string, unknown>;
      if (!payload || payload.version !== 1 || !this.extensionNonce || payload.nonce !== this.extensionNonce) return true;
      if (marker === SUBAGENT_CONTROL_MARKER) {
        const control = typeof payload.requestId === 'string' ? this.subagentControls.get(payload.requestId) : undefined;
        if (control && control.runId === payload.runId && control.kind === payload.kind) {
          if (payload.ok === true) control.ack.resolve();
          else if (payload.ok === false) control.ack.reject(new Error(typeof payload.error === 'string' && payload.error ? payload.error : 'The subagent did not accept the control.'));
        }
      } else if (marker === PI_FAST_MODE_MARKER) {
        this.usage.handleFastModeNotification(payload);
      } else if (marker === PI_READY_MARKER && (payload.capability === 'approvals' || payload.capability === 'tools' || payload.capability === 'subagents' || payload.capability === 'subagent-control' || payload.capability === 'mcp' || payload.capability === 'fast-mode')) {
        if (payload.ready === false) this.extensionCapabilities.delete(payload.capability);
        else this.extensionCapabilities.add(payload.capability);
      } else if (marker === PI_EXTENSION_ERROR_MARKER) {
        this.extensionFailure = typeof payload.message === 'string' ? payload.message : 'Required Pi extension failed.';
        this.extensionCapabilities.clear();
      } else if (marker === PI_TOOL_INPUT_MARKER) {
        this.updateToolInput(payload.toolCallId, payload.toolName, payload.input);
      }
    } catch {
      this.ctx.log('warn', 'pi: malformed extension capability notification');
    }
    return true;
  }

  private updateToolInput(id: unknown, name: unknown, input: unknown): void {
    if (typeof id !== 'string' || typeof name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return;
    const item = this.toolItems.get(id);
    if (!item || item.name !== name || item.status !== 'running') return;
    const args = input as Record<string, unknown>;
    item.input = args;
    item.summary = typeof args.command === 'string' ? args.command : toolPath(args) ?? item.summary;
    this.ctx.emit({ type: 'item.upsert', item: { ...item } });
  }

  private markToolDeclined(id: unknown, name: unknown): void {
    if (typeof id !== 'string' || typeof name !== 'string') return;
    const item = this.toolItems.get(id);
    if (item?.status === 'running' && item.name === name) this.declinedTools.add(id);
  }

  private async finishTurn(): Promise<void> {
    const child = this.child;
    this.statsOverlapped = false;
    this.declinedTools.clear();
    // The turn ends now, but the stats round-trip below is app bookkeeping rather than model work:
    // measuring the wall time after it would fold a stalled request (up to the 10s timeout) into the
    // turn's duration and depress the speed the panel derives from it. A turn that ends after
    // turnStartedAt was reset (or before a start was seen) carries no duration at all, since
    // measuring from 0 would report an epoch-long wall time.
    const wallMs = this.turnStartedAt > 0 ? Date.now() - this.turnStartedAt : undefined;
    this.settleAssistant();
    const goalReply = this.lastStopReason === 'error' ? '' : this.goalReply ?? '';
    const canPublish = () => this.child === child && !this.transportError && !this.stopping;
    this.clearContentBlocks();
    this.assistantModel = undefined;
    try {
      const stats = await withTimeout(
        this.request<{ tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }; cost?: number; contextUsage?: { tokens?: number; contextWindow?: number } | null; sessionFile?: string }>('get_session_stats'),
        10_000,
        'get_session_stats'
      );
      if (!canPublish()) return;
      if (stats.sessionFile) this.ctx.updateRef({ piSessionFile: stats.sessionFile });
      // A snapshot that overlaps a newer run already includes its deferred samples. Keep this
      // turn's streamed usage; the next non-overlapping cumulative snapshot reconciles both.
      if (!this.statsOverlapped) this.usage.applySessionStats(stats);
    } catch (e) {
      // A failed or timed-out stats request must not skip the turn's own accounting: pi reports
      // tokens cumulatively, so the samples it already streamed for this turn are all the app has.
      // Closing the turn outside the try keeps the session's turn count in step with the transcript
      // and lets those samples be the turn's usage. They stay pending in the tracker, so the next
      // cumulative snapshot still reconciles them rather than counting them twice.
      this.ctx.log('debug', `get_session_stats failed: ${errorMessage(e)}`);
    }
    // Accounting cannot publish a completed turn after a transport error or during teardown.
    if (!canPublish()) return;
    // Subagent spend accrued since the last report, so analytics can put it on the model that ran it.
    const { turnCost, turnUsage } = this.usage.finishTurn(this.subagents.drainPendingCost());
    // pi ends a failed turn with an assistant message (stopReason 'error'), not an error event.
    const stopReason = this.steeringInterrupt ? 'aborted' : this.lastStopReason;
    const errorMsg = this.lastErrorMessage;
    this.lastStopReason = null;
    this.lastErrorMessage = null;
    const failed = stopReason === 'error' && errorMsg;
    if (failed) this.info(`Turn failed: ${errorMsg}`, 'error');
    this._busy = false;
    const completion = !failed && stopReason !== 'aborted' ? { goalReply } : undefined;
    this.goalReply = '';
    this.ctx.emit({
      type: 'item.upsert',
      item: {
        id: shortId('turn_'),
        kind: 'turn',
        ts: Date.now(),
        status: failed ? 'failed' : stopReason === 'aborted' ? 'interrupted' : 'completed',
        durationMs: wallMs,
        costUsd: turnCost,
        usage: turnUsage,
        error: failed ? errorMsg : undefined
      }
    }, completion);
    this.turnStartedAt = 0;
  }

  private updateQueued(): void {
    this.ctx.updateMeta({ queued: this.runtimeQueued + this.followUps.length + this.pendingInputs });
  }

  private advanceInputs(): void {
    if (this._busy || this.pendingInputs || this.turnFinishing || this.stopping || this.exited || this.transportError) return;
    const next = this.followUps.shift();
    if (next) {
      // Let send publish after it counts the follow-up as pending, not during the handoff.
      void this.send({ ...next, mode: 'queue' }).catch((error) => {
        this.updateQueued();
        this.ctx.emit({ type: 'error', message: `Pi queued input failed: ${errorMessage(error)}`, fatal: false });
      });
      return;
    }
    this.updateQueued();
    if (!this.idleReported) {
      this.idleReported = true;
      this.ctx.emit({ type: 'status', status: 'idle' });
    }
  }

  private info(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level, text } });
  }

  async send(input: UserInput): Promise<void> {
    if (!this.child) await this.start();
    this.assertExtensionsReady();
    if (input.mode === 'queue' && this.busy) {
      this.followUps.push(input);
      this.updateQueued();
      return;
    }
    const child = this.child;
    const revision = this.inputRevision;
    const assertCurrent = () => {
      if (this.child !== child || this.exited || this.stopping || revision !== this.inputRevision) throw new Error('Pi stopped before the message could be sent.');
    };
    let steeringPending = this.busy;
    if (steeringPending) this.pendingSteers++;
    this.pendingInputs++;
    this.updateQueued();
    // Serialize only cancellation/admission, never a whole model response. Rapid steers each
    // enter once, in order, and queued follow-ups cannot overtake an urgent directive.
    const dispatch = this.inputDispatch.then(async () => {
      assertCurrent();
      await this.turnFinishing;
      if (this._busy && input.mode === 'queue') {
        // An extension can start work between selecting a follow-up and admitting it.
        // Queue must still wait, preserving its place ahead of later follow-ups.
        this.followUps.unshift(input);
        return;
      }
      if (this._busy) {
        this.steeringInterrupt = true;
        this.goalReply = null;
        try {
          await withTimeout(this.request('abort'), 15_000, 'Pi steering cancellation');
          await this.turnFinishing;
          assertCurrent();
          if (this._busy) throw new Error('Pi did not settle after cancellation; stop the session before retrying.');
        } finally {
          this.steeringInterrupt = false;
        }
      }
      assertCurrent();
      if (steeringPending) { this.pendingSteers--; steeringPending = false; }
      await this.promptInput(input);
    });
    const completed = dispatch.finally(() => {
      if (steeringPending) this.pendingSteers--;
      this.pendingInputs--;
      this.updateQueued();
      this.advanceInputs();
    });
    this.inputDispatch = completed.catch(() => undefined);
    await completed;
  }

  private images(input: UserInput): { type: string; data: string; mimeType: string }[] {
    return (input.images ?? []).map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType }));
  }

  private async promptInput(input: UserInput): Promise<void> {
    const child = this.child;
    this.idleReported = false;
    this._busy = true;
    this.settling = false;
    this.turnStartedAt = Date.now();
    this.goalReply = '';
    // Arm the turn here: send() sets turnStartedAt before pi emits agent_start, so the guard in
    // agent_start never fires for a normal prompt and the turn would never be counted.
    this.usage.beginTurn();
    this.ctx.emit({ type: 'status', status: 'running' });
    try {
      await this.request('prompt', { message: input.text, images: this.images(input) });
    } catch (e) {
      if (this.child === child && !this.exited && !this.stopping) {
        // Preflight refused this turn. A later extension-started run must initialize its own reply.
        this.turnStartedAt = 0;
        this.goalReply = null;
        this._busy = false;
      }
      throw e;
    }
  }

  async interrupt(): Promise<void> {
    // Pi already settled. Abort could hit a newer extension run, but a controlled caller
    // must not retire the old turn before its terminal accounting has had a chance to publish.
    const finishing = this.turnFinishing;
    if (finishing) {
      await finishing;
      return;
    }
    this.goalReply = null;
    if (!this.child) return;
    await this.request('abort').catch((e) => this.ctx.log('warn', `abort failed: ${errorMessage(e)}`));
  }

  private resolveContextWindow(provider?: string, model?: string): number | undefined {
    const active = this.ctx.session().activeModel ?? this.ctx.session().config.model;
    const p = provider ?? active?.provider;
    const m = model ?? active?.model;
    if (m) {
      const fromCatalog = (p ? this.models.find((entry) => entry.provider === p && entry.id === m) : undefined) ?? this.models.find((entry) => entry.id === m);
      if (fromCatalog?.contextWindow && Number.isFinite(fromCatalog.contextWindow) && fromCatalog.contextWindow > 0) return fromCatalog.contextWindow;
      if (p) {
        const providers = this.ctx.settings().providers ?? [];
        const resolved = findContextWindow(p, m, modelsForProvider(providers, p));
        if (resolved) return resolved;
      }
    }
    if (!model || !active || active.model === model) return this.activeModelContextWindow;
    return undefined;
  }

  async setModel(model: ModelRef): Promise<void> {
    await this.request('set_model', { provider: model.provider, modelId: model.model });
    this.ctx.updateMeta({ activeModel: model });
    this.activeModelContextWindow = this.resolveContextWindow(model.provider, model.model);
    this.usage.reportModelSwitch(model.provider, model.model);
    await writePiEffortConfig(this.ctx, this.effortFile, this.ctx.effort(), model);
  }

  async setFastMode(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Pi Fast mode must be a boolean.');
    if (this._busy || this.usage.changing) throw new Error('Pi Fast mode can only change while idle.');
    if (!this.child || this.exited) throw new Error('pi process is not running');
    if (!this.extensionCapabilities.has('fast-mode')) throw new Error('Pi Fast mode extension is unavailable. Update Pi and restart the session.');
    const change = this.usage.beginFastModeChange(enabled);
    try {
      // prompt executes an extension command without adding a user/model turn. RPC success alone
      // is insufficient: require the exact nonce/revision acknowledgement from our extension.
      await withTimeout(Promise.all([
        this.request('prompt', { message: `/${PI_FAST_MODE_COMMAND} ${JSON.stringify({ nonce: this.extensionNonce, requestId: change.requestId, revision: change.revision, enabled })}` }),
        change.ack.promise
      ]), 10_000, 'Pi Fast mode acknowledgement');
    } catch (error) {
      this.ctx.updateMeta({ fastModeStatus: { state: 'unavailable', detail: 'Pi Fast mode change was not confirmed. Restart the session before retrying.' } });
      // An acknowledgement can be lost after mutation. Never let an unconfirmed paid tier serve
      // another turn; the next launch reconstructs the last committed preference from config.
      await this.dispose();
      throw error;
    } finally {
      this.usage.clearFastModeChange();
    }
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    await this.request('set_thinking_level', { level: piThinkingLevel(effort) });
    this.ctx.updateMeta({ activeEffort: effort });
    await writePiEffortConfig(this.ctx, this.effortFile, effort, this.ctx.session().activeModel);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await writePiPermissionMode(this.ctx, this.modeFile, mode);
  }

  async compact(): Promise<void> {
    await this.request('compact', {});
  }

  /**
   * Stops or steers one subagent run. The extension command goes straight over RPC `prompt`, so it
   * never becomes a parent message, aborts a busy parent turn or marks an idle session busy; it
   * resolves only when the extension confirms that exact request reached the child.
   */
  async controlSubagent(runId: string, kind: SubagentControlKind, message?: string): Promise<void> {
    if (!this.child || this.exited || this.stopping) throw new Error('pi process is not running');
    if (!this.extensionNonce || !this.extensionCapabilities.has('subagent-control')) throw new Error('Pi subagent controls are unavailable. Restart the session.');
    // Pi renames clashing extension commands (`name:1`, `name:2`) and sends an unmatched slash
    // command to the model as an ordinary prompt. Only send when the bare name is ours alone, so
    // the request (and its nonce) can never become a parent message.
    // Prompt templates and skills of the same name don't count: Pi dispatches extension commands first.
    const listed = await withTimeout(this.request<{ commands?: { name?: unknown; source?: unknown }[] }>('get_commands'), 10_000, 'pi get_commands');
    const claims = (listed?.commands ?? []).filter(({ name, source }) => source === 'extension' &&
      (name === SUBAGENT_CONTROL_COMMAND || (typeof name === 'string' && name.startsWith(`${SUBAGENT_CONTROL_COMMAND}:`))));
    if (claims.length !== 1 || claims[0]?.name !== SUBAGENT_CONTROL_COMMAND) {
      throw new Error(`Pi subagent controls are unavailable: another Pi extension also registers /${SUBAGENT_CONTROL_COMMAND}. Remove it from the Pi profile and restart the session.`);
    }
    const requestId = randomUUID();
    const ack = deferred<void>();
    this.subagentControls.set(requestId, { runId, kind, ack });
    const request = { version: 1, nonce: this.extensionNonce, requestId, runId, kind, ...(message === undefined ? {} : { message }) };
    try {
      await withTimeout(Promise.all([this.request('prompt', { message: `/${SUBAGENT_CONTROL_COMMAND} ${JSON.stringify(request)}` }), ack.promise]), 10_000, `Pi subagent ${kind} confirmation`);
    } finally {
      this.subagentControls.delete(requestId);
    }
  }

  /**
   * Publishes Pi's extension commands, prompt templates and skills. Pi has no change event — an
   * extension can reload its resources mid-session — so this runs at start and after each settled
   * turn; an unchanged list is not re-sent. A failure only costs the composer its suggestions.
   */
  private refreshCommands(): void {
    if (!this.child) return;
    const child = this.child;
    void withTimeout(this.request<{ commands?: unknown }>('get_commands'), 20_000, 'pi get_commands')
      .then((res) => {
        if (this.child === child && !this.exited) reportHarnessCommands(this.ctx, piHarnessCommands(res?.commands));
      })
      .catch((e) => this.ctx.log('debug', `pi get_commands failed: ${errorMessage(e)}`));
  }

  async listModels(): Promise<ModelInfo[]> {
    if (!this.child) return [];
    try {
      const res = await withTimeout(this.request<{ models: PiModel[] }>('get_available_models'), 20_000, 'get_available_models');
      const models = res.models.map(piModelToInfo);
      this.models = this.runtimeMode === 'sdk' ? models : mergePiCatalog(models, this.ctx.settings());
      return this.models;
    } catch (e) {
      this.ctx.log('warn', `get_available_models failed: ${errorMessage(e)}`);
      return this.models;
    }
  }

  async dispose(): Promise<void> {
    this.inputRevision++;
    this.followUps.length = 0;
    this.deferredLines.length = 0;
    this.goalReply = null;
    this.clearContentBlocks();
    this.runtimeQueued = 0;
    this.subagents.clearWakeup();
    this.updateQueued();
    this.usage.close();
    this.extensionCapabilities.clear();
    this.declinedTools.clear();
    // Disposal can detach the runtime before close arrives (and close need not arrive at all).
    this.rejectPending(new Error('Pi stopped before its RPC requests completed.'));
    const child = this.child;
    this.stopping = true;
    if (this.disposal) return this.disposal;
    const operation = Promise.resolve().then(async () => {
      // The graceful stdin-EOF shutdown.
      try {
        if (child) await shutdownChild(child, 1500);
      } finally {
        await this.removePromptFiles?.();
        this.removePromptFiles = undefined;
      }
      this.child = null;
      this.exited = true;
      this._busy = false;
    });
    this.disposal = operation;
    try { await operation; } finally { this.disposal = null; }
  }
}

function formatEventValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return String(value);
  return JSON.stringify(value);
}
