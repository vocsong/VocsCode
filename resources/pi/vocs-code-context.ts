/**
 * Read-only context observer for Pi SDK sessions (Context Engineering Engine, slice CE1).
 *
 * The host loads this extension only when it turned metadata tracing on for the session, and
 * says so explicitly in `VOCS_CODE_CONTEXT_TRACE`. Every handler returns nothing and never
 * writes to the event it is given, so Pi sends the same request with or without it. Handlers
 * catch their own failures: an observer error is counted in the next record, never surfaced to
 * the session. Records carry sizes and token numbers only (see `context-trace.ts`).
 *
 * Pi runs handlers in extension load order, and profile, project and built-in extensions load
 * after this one, so what it sees is not guaranteed to be final. Records say `partial`.
 */
import { randomUUID } from 'node:crypto';
import {
  attributeMessages, attributeSystemPrompt, attributeTools, categoryUsage, CONTEXT_TRACE_MARKER, CONTEXT_TRACE_MAX_BYTES,
  CONTEXT_TRACE_SCHEMA, isTraceLabel, jsonBytes, type CategoryBytes, type ContextCompactionTrace, type ContextInferenceTrace,
  type ContextTrace, type ContextTraceWarning, type InferenceStatus, type ToolShape,
} from './context-trace';

interface ModelLike { provider?: unknown; id?: unknown; contextWindow?: unknown }
interface ContextLike { model?: ModelLike; ui: { notify(message: string, type?: string): void } }
interface UsageLike { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } }
interface EventLike {
  systemPrompt?: unknown;
  systemPromptOptions?: { appendSystemPrompt?: unknown; contextFiles?: unknown; skills?: unknown };
  messages?: unknown;
  payload?: unknown;
  message?: { role?: unknown; stopReason?: unknown; usage?: UsageLike };
  reason?: unknown;
  aborted?: unknown;
  compactionEntry?: { tokensBefore?: unknown };
}
export interface PiObserverHost {
  on(name: string, handler: (event: EventLike, ctx: ContextLike) => unknown): unknown;
  getAllTools(): ToolShape[] & Array<{ name?: unknown }>;
  getActiveTools(): string[];
}
export interface ObserverOptions {
  emit(ctx: ContextLike, record: ContextTrace): void;
  now?: () => number;
  tag?: string;
}

const tokens = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
const labelOf = (value: unknown): string | undefined => isTraceLabel(value) ? value : undefined;
const copy = (bytes: CategoryBytes): CategoryBytes =>
  Object.fromEntries(Object.entries(bytes).map(([category, entry]) => [category, { ...entry! }])) as CategoryBytes;

interface Pending {
  id: string;
  startedAt: number;
  bytes: CategoryBytes;
  provider?: string;
  modelId?: string;
  contextWindow?: number;
  payloadBytes?: number;
  payloadRequests: number;
  systemSeen: boolean;
}

/** Register the observer's handlers on `pi`. Exported separately so tests can supply `emit`. */
export function observeContext(pi: PiObserverHost, options: ObserverOptions): void {
  const now = options.now ?? Date.now;
  const tag = options.tag ?? randomUUID().slice(0, 8);
  let sequence = 0;
  let errors = 0;
  let system: CategoryBytes | undefined;
  let pending: Pending | undefined;

  const send = (ctx: ContextLike, record: ContextTrace) => {
    try {
      // The observer's own plain record: serializing it runs no foreign code.
      if (JSON.stringify(record).length > CONTEXT_TRACE_MAX_BYTES) throw new Error('record too large');
      options.emit(ctx, record);
    } catch {
      errors++;
    }
  };
  const finish = (ctx: ContextLike, status: InferenceStatus, usage?: UsageLike, warnings: ContextTraceWarning[] = []) => {
    const done = pending;
    pending = undefined;
    if (!done) return;
    const input = tokens(usage?.input);
    const cacheRead = tokens(usage?.cacheRead);
    const cacheWrite = tokens(usage?.cacheWrite);
    // Scale shares to everything the provider counted as prompt: uncached, cache reads and cache writes.
    const measured = input === undefined ? undefined : input + (cacheRead ?? 0) + (cacheWrite ?? 0);
    const cost = usage?.cost?.total;
    const categories = categoryUsage(done.bytes, measured);
    const record: ContextInferenceTrace = {
      schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'inference', inferenceId: `${tag}-${done.id}`, sequence: ++sequence,
      harness: 'pi', runtime: 'sdk', timestamp: done.startedAt,
      observationLevel: done.payloadRequests ? 'provider-payload' : 'logical', coverage: 'partial', categories,
      inputBytes: categories.reduce((sum, entry) => sum + entry.bytes, 0), payloadRequests: done.payloadRequests,
      costBasis: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? 'api-equivalent-estimate' : 'unknown',
      status, observerErrors: errors,
      warnings: [...new Set<ContextTraceWarning>([
        ...warnings,
        ...(done.payloadRequests ? [] : ['no-provider-payload' as const]),
        ...(input === undefined ? ['usage-missing' as const] : []),
        ...(done.systemSeen ? [] : ['system-prompt-unobserved' as const]),
      ])],
      ...(done.provider ? { provider: done.provider } : {}),
      ...(done.modelId ? { modelId: done.modelId } : {}),
      ...(done.payloadBytes !== undefined ? { payloadBytes: done.payloadBytes } : {}),
      ...(done.contextWindow !== undefined ? { contextWindow: done.contextWindow } : {}),
      ...(input !== undefined ? { inputTokens: input } : {}),
      ...(tokens(usage?.output) !== undefined ? { outputTokens: tokens(usage?.output) } : {}),
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
      ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}),
      latencyMs: Math.max(0, now() - done.startedAt),
    };
    errors = 0;
    send(ctx, record);
  };
  const guard = (handler: (event: EventLike, ctx: ContextLike) => void) => (event: EventLike, ctx: ContextLike): undefined => {
    try {
      handler(event, ctx);
    } catch {
      errors++;
    }
    return undefined;
  };

  pi.on('before_agent_start', guard((event) => {
    const options = event.systemPromptOptions ?? {};
    system = attributeSystemPrompt({
      systemPrompt: typeof event.systemPrompt === 'string' ? event.systemPrompt : '',
      appendSystemPrompt: typeof options.appendSystemPrompt === 'string' ? options.appendSystemPrompt : undefined,
      contextFiles: Array.isArray(options.contextFiles) ? options.contextFiles : undefined,
      skills: Array.isArray(options.skills) ? options.skills : undefined,
    });
  }));
  pi.on('context', guard((event, ctx) => {
    // A new model call before the last one finished: retried or replaced; its outcome is unknown.
    if (pending) finish(ctx, 'unknown', undefined, ['superseded-before-completion']);
    const bytes = system ? copy(system) : {};
    const active = new Set(pi.getActiveTools());
    attributeTools(pi.getAllTools().filter((tool) => typeof tool.name === 'string' && active.has(tool.name)), bytes);
    attributeMessages(Array.isArray(event.messages) ? event.messages : [], bytes);
    const window = tokens(ctx.model?.contextWindow);
    pending = {
      id: String(sequence + 1), startedAt: now(), bytes, payloadRequests: 0, systemSeen: !!system,
      provider: labelOf(ctx.model?.provider), modelId: labelOf(ctx.model?.id),
      ...(window !== undefined ? { contextWindow: window } : {}),
    };
  }));
  pi.on('before_provider_request', guard((event) => {
    if (!pending) return;
    pending.payloadRequests++;
    pending.payloadBytes = jsonBytes(event.payload);
  }));
  pi.on('message_end', guard((event, ctx) => {
    if (event.message?.role !== 'assistant') return;
    const reason = event.message.stopReason;
    finish(ctx, reason === 'error' ? 'failed' : reason === 'aborted' ? 'cancelled' : 'completed', event.message.usage);
  }));
  const compaction = (status: ContextCompactionTrace['status']) => guard((event, ctx) => {
    const reason = event.reason;
    if (reason !== 'manual' && reason !== 'threshold' && reason !== 'overflow') return;
    const tokensBefore = tokens(event.compactionEntry?.tokensBefore);
    send(ctx, { schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'compaction', sequence: ++sequence, timestamp: now(), reason, status,
      ...(tokensBefore !== undefined ? { tokensBefore } : {}) });
  });
  pi.on('session_compact', compaction('completed'));
  pi.on('session_compact_failed', (event, ctx) => compaction(event.aborted === true ? 'cancelled' : 'failed')(event, ctx));
}

export default function vocsCodeContext(pi: PiObserverHost): void {
  const nonce = process.env.VOCS_CODE_PI_NONCE;
  if (process.env.VOCS_CODE_CONTEXT_TRACE !== 'metadata' || !nonce) return;
  observeContext(pi, {
    emit: (ctx, record) => ctx.ui.notify(CONTEXT_TRACE_MARKER + JSON.stringify({ version: 1, nonce, record }), 'info'),
  });
}
