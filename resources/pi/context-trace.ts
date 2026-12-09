/**
 * Context trace records: what one model inference was given, attributed by category, without any
 * content. Shared by the Pi observer extension and the host, so it imports nothing outside Node.
 *
 * Every count here is metadata: byte sizes, token numbers, enums and local IDs. No prompt text,
 * message text, tool arguments, paths, headers or provider and model identifiers ever enter a
 * record; the session's own metadata already names its model. `parseContextTrace` is an
 * allowlist of numbers, enums and the observer's own local IDs: a field it does not name never
 * survives, and no free-text field exists, so a record cannot smuggle content through.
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
/** The observer sees Pi's logical request, never the serialized provider payload. */
export type ObservationLevel = 'logical';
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
  /** Order within the session's trace. There is no other identifier: nothing a record names can carry content. */
  sequence: number;
  harness: 'pi';
  runtime: 'sdk';
  timestamp: number;
  observationLevel: ObservationLevel;
  /** `complete-at-hook` is never claimed: later profile, project and built-in extensions may still change the request. */
  coverage: 'partial' | 'unavailable';
  categories: CategoryUsage[];
  inputBytes: number;
  /**
   * Times Pi's provider-payload hook fired for this inference. Not an attempt count: a provider
   * retry inside Pi resends the same payload without firing the hook again.
   */
  payloadHookCalls: number;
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
  /** Usage Pi reports for the whole compaction, which may span several summary calls. */
  summaryInputTokens?: number;
  summaryOutputTokens?: number;
}

export type ContextTrace = ContextInferenceTrace | ContextCompactionTrace;

export const CONTEXT_TRACE_WARNINGS = [
  'payload-hook-not-fired', 'usage-missing', 'superseded-before-completion', 'system-prompt-unobserved', 'opaque-values-skipped',
] as const;
export type ContextTraceWarning = typeof CONTEXT_TRACE_WARNINGS[number];

/** Sizes the observer measured, by category, before any token numbers are known. */
export type CategoryBytes = Partial<Record<ContextCategory, { segments: number; bytes: number }>>;

/** Strings longer than this are counted by length instead of scanned, so measuring stays bounded. */
const SCAN_LIMIT = 65_536;

/**
 * UTF-8 length without Node's Buffer, so the renderer can use this module too. A very long string
 * is counted as one byte per code unit: the number is an estimate either way, and scanning it
 * would hold up the model call.
 */
function utf8(text: string): number {
  if (text.length > SCAN_LIMIT) return text.length;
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
 * How measuring treats values it must not look inside. The observer passes Node's Proxy check:
 * even listing a Proxy's keys runs code. A skipped value counts as zero and is reported.
 */
export interface MeasureOptions { isOpaque?: (value: object) => boolean }
interface Measure { isOpaque: (value: object) => boolean; opaque: number; budget: number }
const measure = (options: MeasureOptions = {}): Measure => ({ isOpaque: options.isOpaque ?? (() => false), opaque: 0, budget: 200_000 });

/** An own data property's value. Never runs a getter; an accessor or an opaque holder yields undefined. */
function own(m: Measure, holder: unknown, key: string): unknown {
  if (!holder || typeof holder !== 'object') return undefined;
  if (m.isOpaque(holder)) { m.opaque++; return undefined; }
  const descriptor = Object.getOwnPropertyDescriptor(holder, key);
  if (descriptor && !('value' in descriptor)) { m.opaque++; return undefined; }
  return descriptor?.value;
}

/**
 * Approximate JSON size of a value Pi owns, without serializing it. Only own enumerable data
 * properties are read, so no `toJSON`, getter or other code on the value runs, and opaque values
 * (proxies) are skipped. Cycles count once; very deep or very large values stop at a bound.
 */
function sizeOf(m: Measure, value: unknown, depth = 0): number {
  if (--m.budget < 0 || depth > 64) return 0;
  if (value === null) return 4;
  switch (typeof value) {
    case 'string': return utf8(value) + 2;
    case 'number': return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean': return value ? 4 : 5;
    case 'object': break;
    default: return 0;
  }
  const object = value as object;
  if (m.isOpaque(object)) { m.opaque++; return 0; }
  if (m.budget < 0) return 0;
  let bytes = 2;
  let fields = 0;
  for (const key of Object.keys(object)) {
    if (m.budget < 0) break;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value === 'function' || descriptor.value === undefined) continue;
    bytes += sizeOf(m, descriptor.value, depth + 1) + (Array.isArray(object) ? 0 : utf8(key) + 3) + (fields++ ? 1 : 0);
  }
  return bytes;
}

/** Approximate JSON size of a value, read the same safe way as `attributeContext`. Never throws. */
export function jsonBytes(value: unknown, options: MeasureOptions = {}): number {
  try {
    return sizeOf(measure(options), value);
  } catch {
    return 0;
  }
}

/** Pi's own system prompt sections, by what produced them. Any other name came from an extension. */
const SECTION_CATEGORIES: Record<string, ContextCategory> = {
  preamble: 'harness-system', tools: 'harness-system', rules: 'harness-system', docs: 'harness-system', cwd: 'harness-system',
  addendum: 'application-instructions', project_context: 'project-instructions', skills: 'skills',
};

/** An array's own length, read only when the array is plain data; a proxy is skipped before anything on it is read. */
function lengthOf(m: Measure, value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  if (m.isOpaque(value)) { m.opaque++; return 0; }
  return value.length;
}

function textBytes(m: Measure, content: unknown): number {
  if (typeof content === 'string') return utf8(content);
  const length = lengthOf(m, content);
  if (length === undefined) return sizeOf(m, content);
  let bytes = 0;
  for (let i = 0; i < length && --m.budget >= 0; i++) {
    const part = own(m, content, String(i));
    const text = own(m, part, 'text');
    bytes += typeof text === 'string' ? utf8(text) : sizeOf(m, part);
  }
  return bytes;
}

function partBytes(m: Measure, content: unknown, into: CategoryBytes, category: ContextCategory): void {
  const length = lengthOf(m, content);
  if (length === undefined) {
    add(into, typeof content === 'string' ? category : 'unattributed', typeof content === 'string' ? utf8(content) : sizeOf(m, content));
    return;
  }
  let bytes = 0;
  for (let i = 0; i < length && --m.budget >= 0; i++) {
    const part = own(m, content, String(i));
    const type = own(m, part, 'type');
    if (type === 'image') {
      const data = own(m, part, 'data');
      add(into, 'media', typeof data === 'string' ? data.length : sizeOf(m, part));
    } else if (type === 'text' || type === 'thinking') {
      const text = own(m, part, type);
      bytes += typeof text === 'string' ? utf8(text) : sizeOf(m, part);
    } else bytes += sizeOf(m, part);
  }
  add(into, category, bytes);
}

/** What `attributeContext` found, beyond the bytes: whether a system prompt was present, and skipped values. */
export interface Attribution { bytes: CategoryBytes; systemSeen: boolean; opaque: number }

/**
 * Attribute the full logical request Pi is about to send: the messages of the
 * `context_with_system` hook, system messages included. System messages are replayed in order
 * (later ones replace or remove named sections and add or remove tools), so the result is the
 * prompt and tool set as Pi will send them, plus the conversation.
 */
export function attributeContext(messages: unknown, options: MeasureOptions = {}): Attribution {
  const m = measure(options);
  const into: CategoryBytes = {};
  const sections = new Map<string, unknown>();
  const tools = new Map<string, unknown>();
  let systemSeen = false;
  let extraInstructions = 0;
  const count = lengthOf(m, messages) ?? 0;
  for (let i = 0; i < count && --m.budget >= 0; i++) {
    const list = messages as unknown[];
    const message = own(m, list, String(i));
    const role = own(m, message, 'role');
    if (role === 'system') {
      const content = own(m, message, 'content');
      const contentBytes = textBytes(m, content);
      // The leading system message's content is a forced prompt; later content adds instructions.
      if (!systemSeen) add(into, 'harness-system', contentBytes, contentBytes ? 1 : 0);
      else extraInstructions += contentBytes;
      systemSeen = true;
      const patch = own(m, message, 'sections');
      if (patch && typeof patch === 'object' && !m.isOpaque(patch)) {
        for (const name of Object.keys(patch)) {
          const value = own(m, patch, name);
          if (value === null) sections.delete(name);
          else if (value !== undefined) sections.set(name, value);
        }
      }
      // Same order as Pi's own replay (pi-ai getCurrentTools): removals, then additions, so a
      // tool removed and redeclared in one message stays.
      const removed = own(m, message, 'toolsRemoved');
      const removedCount = lengthOf(m, removed) ?? 0;
      if (removedCount) {
        for (let t = 0; t < removedCount && --m.budget >= 0; t++) {
          const ref = own(m, removed, String(t));
          const name = typeof ref === 'string' ? ref : own(m, ref, 'name');
          if (typeof name === 'string') tools.delete(name);
        }
      }
      const added = own(m, message, 'toolsAdded');
      const addedCount = lengthOf(m, added) ?? 0;
      if (addedCount) {
        for (let t = 0; t < addedCount && --m.budget >= 0; t++) {
          const tool = own(m, added, String(t));
          const name = own(m, tool, 'name');
          if (typeof name === 'string') tools.set(name, tool);
        }
      }
      continue;
    }
    switch (role) {
      case 'user': partBytes(m, own(m, message, 'content'), into, 'user-messages'); break;
      case 'assistant': partBytes(m, own(m, message, 'content'), into, 'assistant-messages'); break;
      case 'toolResult': case 'bashExecution': partBytes(m, own(m, message, 'content'), into, 'tool-results'); break;
      case 'compactionSummary': case 'branchSummary': {
        const summary = own(m, message, 'summary');
        add(into, 'checkpoints', typeof summary === 'string' ? utf8(summary) : sizeOf(m, message));
        break;
      }
      default: add(into, 'unattributed', sizeOf(m, message));
    }
  }
  for (const [name, value] of sections) add(into, SECTION_CATEGORIES[name] ?? 'unattributed', typeof value === 'string' ? utf8(value) : sizeOf(m, value));
  if (extraInstructions) add(into, 'unattributed', extraInstructions);
  for (const tool of tools.values()) add(into, 'tool-schemas', sizeOf(m, tool));
  return { bytes: into, systemSeen, opaque: m.opaque };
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
    const numbers = { tokensBefore: optional(value.tokensBefore, count), summaryInputTokens: optional(value.summaryInputTokens, count),
      summaryOutputTokens: optional(value.summaryOutputTokens, count) };
    if (!['manual', 'threshold', 'overflow'].includes(value.reason as string) ||
        !['completed', 'failed', 'cancelled'].includes(value.status as string) || Object.values(numbers).some((n) => n === null)) return null;
    return { schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'compaction', sequence: value.sequence, timestamp: value.timestamp,
      reason: value.reason as ContextCompactionTrace['reason'], status: value.status as ContextCompactionTrace['status'],
      ...Object.fromEntries(Object.entries(numbers).filter(([, n]) => n !== undefined)) };
  }
  if (value.kind !== 'inference' || value.harness !== 'pi' || value.runtime !== 'sdk' ||
      value.observationLevel !== 'logical' ||
      !['partial', 'unavailable'].includes(value.coverage as string) ||
      !['completed', 'failed', 'cancelled', 'unknown'].includes(value.status as string) ||
      !['api-equivalent-estimate', 'unknown'].includes(value.costBasis as string) ||
      !count(value.inputBytes) || !count(value.payloadHookCalls) || !count(value.observerErrors) ||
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
    contextWindow: optional(value.contextWindow, count),
    inputTokens: optional(value.inputTokens, count), outputTokens: optional(value.outputTokens, count),
    cacheReadTokens: optional(value.cacheReadTokens, count), cacheWriteTokens: optional(value.cacheWriteTokens, count),
    costUsd: optional(value.costUsd, amount), latencyMs: optional(value.latencyMs, count),
  };
  if (Object.values(fields).some((field) => field === null)) return null;
  const present = Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined));
  return {
    schemaVersion: CONTEXT_TRACE_SCHEMA, kind: 'inference', sequence: value.sequence,
    harness: 'pi', runtime: 'sdk', timestamp: value.timestamp,
    observationLevel: value.observationLevel as ObservationLevel, coverage: value.coverage as ContextInferenceTrace['coverage'],
    categories, inputBytes: value.inputBytes, payloadHookCalls: value.payloadHookCalls,
    costBasis: value.costBasis as ContextInferenceTrace['costBasis'], status: value.status as InferenceStatus,
    warnings: [...new Set(value.warnings as ContextTraceWarning[])], observerErrors: value.observerErrors,
    ...present,
  };
}
