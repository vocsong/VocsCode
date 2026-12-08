/**
 * Context trace records: what one model inference was given, attributed by category, without any
 * content. Shared by the Pi observer extension and the host, so it imports nothing outside Node.
 *
 * Every count here is metadata: byte sizes, token numbers, enums and local IDs. No prompt text,
 * message text, tool arguments, paths or headers ever enter a record. `parseContextTrace` is an
 * allowlist: a field it does not name never survives, so a record cannot smuggle content through.
 */
export const CONTEXT_TRACE_MARKER = 'VCODE_PI_CONTEXT::';
export const CONTEXT_TRACE_SCHEMA = 1;
/** One in-flight inference record at most this large crosses the RPC boundary. */
export const CONTEXT_TRACE_MAX_BYTES = 8_192;

export const CONTEXT_CATEGORIES = [
  'harness-system', 'application-instructions', 'project-instructions', 'skills', 'tool-schemas',
  'user-messages', 'assistant-messages', 'tool-results', 'checkpoints', 'media', 'unattributed',
] as const;
export type ContextCategory = typeof CONTEXT_CATEGORIES[number];
export type TokenQuality = 'measured' | 'estimated' | 'unavailable';
export type ObservationLevel = 'logical' | 'provider-payload';
export type InferenceStatus = 'completed' | 'failed' | 'cancelled' | 'unknown';

export interface CategoryUsage {
  category: ContextCategory;
  segments: number;
  bytes: number;
  /** Bytes scaled to the provider-measured input total, or a 4-bytes-per-token guess without one. */
  estimatedTokens: number;
  quality: TokenQuality;
}

export interface ContextInferenceTrace {
  schemaVersion: typeof CONTEXT_TRACE_SCHEMA;
  kind: 'inference';
  /** Local to one observer process; never a provider or account identifier. */
  inferenceId: string;
  sequence: number;
  harness: 'pi';
  runtime: 'sdk';
  provider?: string;
  modelId?: string;
  timestamp: number;
  observationLevel: ObservationLevel;
  /** `complete-at-hook` is never claimed: later profile, project and built-in extensions may still change the request. */
  coverage: 'partial' | 'unavailable';
  categories: CategoryUsage[];
  inputBytes: number;
  /** Provider payload size as this observer saw it, when the provider path exposes one. */
  payloadBytes?: number;
  /** Provider requests seen for this inference; more than one means a retry. */
  payloadRequests: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  costBasis: 'api-equivalent-estimate' | 'unknown';
  latencyMs?: number;
  status: InferenceStatus;
  warnings: ContextTraceWarning[];
  /** Observer handler failures and records dropped since the previous record. */
  observerErrors: number;
}

export interface ContextCompactionTrace {
  schemaVersion: typeof CONTEXT_TRACE_SCHEMA;
  kind: 'compaction';
  sequence: number;
  timestamp: number;
  reason: 'manual' | 'threshold' | 'overflow';
  status: 'completed' | 'failed' | 'cancelled';
  tokensBefore?: number;
}

export type ContextTrace = ContextInferenceTrace | ContextCompactionTrace;

export const CONTEXT_TRACE_WARNINGS = [
  'no-provider-payload', 'usage-missing', 'superseded-before-completion', 'system-prompt-unobserved',
] as const;
export type ContextTraceWarning = typeof CONTEXT_TRACE_WARNINGS[number];

/** Sizes the observer measured, by category, before any token numbers are known. */
export type CategoryBytes = Partial<Record<ContextCategory, { segments: number; bytes: number }>>;

/** UTF-8 length without Node's Buffer, so the renderer can use this module too. */
function utf8(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}
const add = (into: CategoryBytes, category: ContextCategory, bytes: number, segments = 1): void => {
  if (bytes <= 0 && segments <= 0) return;
  const entry = into[category] ?? { segments: 0, bytes: 0 };
  entry.segments += segments;
  entry.bytes += Math.max(0, bytes);
  into[category] = entry;
};
/**
 * Approximate JSON size of a value Pi owns, without serializing it. Only own enumerable data
 * properties are read, so no `toJSON`, getter or other code on the value runs: measuring can't
 * change what Pi sends. Cycles count once; very deep or very large values stop at a bound.
 */
export function jsonBytes(value: unknown): number {
  const seen = new WeakSet<object>();
  let budget = 200_000;
  const size = (node: unknown, depth: number): number => {
    if (--budget < 0 || depth > 64) return 0;
    if (node === null) return 4;
    switch (typeof node) {
      case 'string': return utf8(node) + 2;
      case 'number': return Number.isFinite(node) ? String(node).length : 4;
      case 'boolean': return node ? 4 : 5;
      case 'object': break;
      default: return 0;
    }
    const object = node as object;
    if (seen.has(object)) return 0;
    seen.add(object);
    let bytes = 2;
    let fields = 0;
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || !('value' in descriptor) || typeof descriptor.value === 'function' || descriptor.value === undefined) continue;
      bytes += size(descriptor.value, depth + 1) + (Array.isArray(object) ? 0 : utf8(key) + 3) + (fields++ ? 1 : 0);
    }
    return bytes;
  };
  try {
    return size(value, 0);
  } catch {
    return 0;
  }
}

const SECRET_SHAPE = /^(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|ya29\.|eyJ)/i;

/**
 * A provider or model identifier, never free text. Short labels only; no absolute or deep paths,
 * no credential prefixes and no long token-like runs, so a misconfigured value can't carry a
 * secret or a path into a record.
 */
export function isTraceLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 96 && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(value) &&
    !/^[A-Za-z]:/.test(value) && value.split('/').length <= 3 && !value.includes('//') &&
    !/(^|\/)\.{1,2}(\/|$)/.test(value) && !SECRET_SHAPE.test(value) && !/[A-Za-z0-9]{40,}/.test(value);
}

export interface SystemPromptShape {
  systemPrompt: string;
  appendSystemPrompt?: string;
  contextFiles?: ReadonlyArray<{ content?: unknown }>;
  skills?: ReadonlyArray<{ name?: unknown; description?: unknown }>;
}

/**
 * Split the rendered system prompt into what Pi built, what the app appended, project
 * instruction files and the skill list. The remainder after the three known parts is the harness.
 */
export function attributeSystemPrompt(shape: SystemPromptShape, into: CategoryBytes = {}): CategoryBytes {
  const total = utf8(shape.systemPrompt);
  const append = shape.appendSystemPrompt ? utf8(shape.appendSystemPrompt) : 0;
  const files = (shape.contextFiles ?? []).map((file) => typeof file.content === 'string' ? utf8(file.content) : 0);
  const skills = (shape.skills ?? []).map((skill) => jsonBytes({ name: skill.name, description: skill.description }));
  const known = append + files.reduce((a, b) => a + b, 0) + skills.reduce((a, b) => a + b, 0);
  add(into, 'application-instructions', append, append ? 1 : 0);
  add(into, 'project-instructions', files.reduce((a, b) => a + b, 0), files.length);
  add(into, 'skills', skills.reduce((a, b) => a + b, 0), skills.length);
  add(into, 'harness-system', Math.max(0, total - known), 1);
  return into;
}

export interface ToolShape { name?: unknown; description?: unknown; parameters?: unknown }

export function attributeTools(tools: ReadonlyArray<ToolShape>, into: CategoryBytes = {}): CategoryBytes {
  for (const tool of tools) add(into, 'tool-schemas', jsonBytes({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  return into;
}

interface PartShape { type?: unknown; text?: unknown; data?: unknown; thinking?: unknown }

function partBytes(parts: unknown, into: CategoryBytes, text: ContextCategory): void {
  if (typeof parts === 'string') {
    add(into, text, utf8(parts));
    return;
  }
  if (!Array.isArray(parts)) {
    add(into, 'unattributed', jsonBytes(parts));
    return;
  }
  let textBytes = 0;
  for (const part of parts as PartShape[]) {
    if (part?.type === 'image') add(into, 'media', typeof part.data === 'string' ? part.data.length : jsonBytes(part));
    else if (part?.type === 'text' && typeof part.text === 'string') textBytes += utf8(part.text);
    else if (part?.type === 'thinking' && typeof part.thinking === 'string') textBytes += utf8(part.thinking);
    else textBytes += jsonBytes(part);
  }
  add(into, text, textBytes);
}

/** Attribute Pi's logical conversation (the `context` hook's messages, which exclude system messages). */
export function attributeMessages(messages: ReadonlyArray<unknown>, into: CategoryBytes = {}): CategoryBytes {
  for (const message of messages) {
    const m = (message ?? {}) as { role?: unknown; content?: unknown; summary?: unknown };
    switch (m.role) {
      case 'user': partBytes(m.content, into, 'user-messages'); break;
      case 'assistant': partBytes(m.content, into, 'assistant-messages'); break;
      case 'toolResult': case 'bashExecution': partBytes(m.content ?? jsonBytes(m), into, 'tool-results'); break;
      case 'compactionSummary': case 'branchSummary':
        add(into, 'checkpoints', typeof m.summary === 'string' ? utf8(m.summary) : jsonBytes(m)); break;
      default: add(into, 'unattributed', jsonBytes(m));
    }
  }
  return into;
}

/**
 * Turn measured bytes into per-category usage. With a provider-measured input total, each
 * category gets its byte share of that total; without one, a 4-bytes-per-token guess. Either way
 * the numbers are estimates: aggregate provider usage is never an exact per-category count.
 */
export function categoryUsage(bytes: CategoryBytes, measuredInput?: number): CategoryUsage[] {
  const entries = CONTEXT_CATEGORIES.flatMap((category) => {
    const entry = bytes[category];
    return entry && (entry.bytes > 0 || entry.segments > 0) ? [{ category, ...entry }] : [];
  });
  const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const scale = measuredInput !== undefined && measuredInput > 0 && total > 0 ? measuredInput / total : undefined;
  return entries.map(({ category, segments, bytes: size }) => ({
    category, segments, bytes: size,
    estimatedTokens: Math.round(scale !== undefined ? size * scale : size / 4),
    quality: 'estimated',
  }));
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const label = isTraceLabel;
const optional = <T>(value: unknown, check: (v: unknown) => v is T): T | undefined | null =>
  value === undefined ? undefined : check(value) ? value : null;

/**
 * Validate a record from the observer. Returns a fresh object holding only named fields, or
 * null when anything is out of shape. Strings are restricted to short labels, so no free text
 * (a prompt, a path, an error message) can pass.
 */
export function parseContextTrace(value: unknown): ContextTrace | null {
  if (!isRecord(value) || value.schemaVersion !== CONTEXT_TRACE_SCHEMA || !count(value.sequence) || !count(value.timestamp)) return null;
  if (value.kind === 'compaction') {
    const tokensBefore = optional(value.tokensBefore, count);
    if (!['manual', 'threshold', 'overflow'].includes(value.reason as string) ||
        !['completed', 'failed', 'cancelled'].includes(value.status as string) || tokensBefore === null) return null;
    return { schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'compaction', sequence: value.sequence, timestamp: value.timestamp,
      reason: value.reason as ContextCompactionTrace['reason'], status: value.status as ContextCompactionTrace['status'],
      ...(tokensBefore !== undefined ? { tokensBefore } : {}) };
  }
  if (value.kind !== 'inference' || value.harness !== 'pi' || value.runtime !== 'sdk' || !label(value.inferenceId) ||
      !['logical', 'provider-payload'].includes(value.observationLevel as string) ||
      !['partial', 'unavailable'].includes(value.coverage as string) ||
      !['completed', 'failed', 'cancelled', 'unknown'].includes(value.status as string) ||
      !['api-equivalent-estimate', 'unknown'].includes(value.costBasis as string) ||
      !count(value.inputBytes) || !count(value.payloadRequests) || !count(value.observerErrors) ||
      !Array.isArray(value.categories) || value.categories.length > CONTEXT_CATEGORIES.length ||
      !Array.isArray(value.warnings) || value.warnings.length > CONTEXT_TRACE_WARNINGS.length) return null;
  const categories: CategoryUsage[] = [];
  for (const entry of value.categories) {
    if (!isRecord(entry) || !CONTEXT_CATEGORIES.includes(entry.category as ContextCategory) || !count(entry.segments) ||
        !count(entry.bytes) || !count(entry.estimatedTokens) || !['measured', 'estimated', 'unavailable'].includes(entry.quality as string) ||
        categories.some((seen) => seen.category === entry.category)) return null;
    categories.push({ category: entry.category as ContextCategory, segments: entry.segments, bytes: entry.bytes,
      estimatedTokens: entry.estimatedTokens, quality: entry.quality as TokenQuality });
  }
  if (!value.warnings.every((warning) => CONTEXT_TRACE_WARNINGS.includes(warning as ContextTraceWarning))) return null;
  const fields = {
    provider: optional(value.provider, label), modelId: optional(value.modelId, label),
    payloadBytes: optional(value.payloadBytes, count), contextWindow: optional(value.contextWindow, count),
    inputTokens: optional(value.inputTokens, count), outputTokens: optional(value.outputTokens, count),
    cacheReadTokens: optional(value.cacheReadTokens, count), cacheWriteTokens: optional(value.cacheWriteTokens, count),
    costUsd: optional(value.costUsd, amount), latencyMs: optional(value.latencyMs, count),
  };
  if (Object.values(fields).some((field) => field === null)) return null;
  const present = Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined));
  return {
    schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'inference', inferenceId: value.inferenceId, sequence: value.sequence,
    harness: 'pi', runtime: 'sdk', timestamp: value.timestamp,
    observationLevel: value.observationLevel as ObservationLevel, coverage: value.coverage as ContextInferenceTrace['coverage'],
    categories, inputBytes: value.inputBytes, payloadRequests: value.payloadRequests,
    costBasis: value.costBasis as ContextInferenceTrace['costBasis'], status: value.status as InferenceStatus,
    warnings: [...new Set(value.warnings as ContextTraceWarning[])], observerErrors: value.observerErrors,
    ...present,
  };
}
