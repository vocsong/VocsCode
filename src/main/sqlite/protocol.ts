/**
 * Typed RPC protocol shared between the main-process SQLite worker host (`host.ts`),
 * the worker thread (`worker.ts`), and main-process SQLite clients (`SearchIndex`, `MemoryStore`).
 *
 * Extensible for Slice 3's `analytics.*` SQLite operations without changing the transport layer.
 * No Electron imports.
 */
import { createHash } from 'node:crypto';
import {
  evidenceKey,
  type EvidenceSource,
  type IntelligenceAuditEntry,
  type MemoryKind,
  type MemoryRecord,
  type MemoryRecordInput,
  type MemoryScope,
  type MemoryState,
  type MemoryType,
  type MemoryVerification
} from '../../shared/intelligence';
import type { ExecutionRecord, TurnRecord } from '../../shared/analytics/records';
import type { SearchCategory, SearchResult } from '../../shared/types';

export type SqlitePriority = 'interactive' | 'write' | 'background';

export type SqliteErrorCode =
  | 'SQLITE_UNAVAILABLE'
  | 'WORKER_CRASHED'
  | 'WORKER_TIMEOUT'
  | 'SHUTDOWN'
  | 'SQLITE_ERROR'
  | 'INVALID_REQUEST';

export class SqliteWorkerError extends Error {
  readonly code: SqliteErrorCode;

  constructor(code: SqliteErrorCode, message: string) {
    super(message);
    this.name = 'SqliteWorkerError';
    this.code = code;
  }
}

export function isSqliteWorkerError(error: unknown): error is SqliteWorkerError {
  return error instanceof SqliteWorkerError;
}

/* ------------------------------------------------------------------ */
/* Shared Search & Memory value types                                 */
/* ------------------------------------------------------------------ */

export const LOCAL_LEARNING_ORIGIN = 'agent:local-learning';

export interface SearchMetaRow {
  sessionId: string;
  title: string;
  goal: string;
  context: string;
}

export interface SearchIndexedItem {
  itemId: string;
  kind: SearchResult['kind'];
  ts: number;
  text: string;
}

export interface SearchFileCoverage {
  mtime: number;
  size: number;
}

/** Everything a caller may see, decided before any row is read. */
export interface MemoryVisibility {
  projectId: string;
  /** Branch-scope records surface only for a session on that branch. */
  branch?: string;
  /** Session-scope records surface only for that session. */
  sessionId?: string;
  /** Collections the project is a member of; their records are visible. */
  collectionIds: string[];
  /** Current authors allowed in each granted collection (if supplied, enforced before FTS ranking). */
  collectionProjects?: Record<string, string[]>;
  /** Personal records are served only when the user turned that on. */
  personal: boolean;
  /** Generic tool reads must not enumerate passive transcript excerpts. */
  excludeLocalLearning?: boolean;
}

export interface MemoryFilter {
  states?: MemoryState[];
  types?: MemoryType[];
  scopes?: MemoryScope[];
  /** Only passive notes from these already-authorized sessions; searches require all terms. */
  localLearningFrom?: readonly string[];
  /** Include records whose `expiresAt` has passed. Off by default: expired is history. */
  includeExpired?: boolean;
  limit?: number;
}

export interface MemorySearchHit {
  record: MemoryRecord;
  /** bm25 rank mapped to 0..1 within the result set (1 = best). */
  score: number;
  snippet: string;
  /** True when only some of the query terms matched. */
  partial: boolean;
}

export type ScopeAddress = Pick<MemoryRecordInput, 'scope' | 'branch' | 'sessionId' | 'collectionId'>;

export function normalizeMemoryText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim() || text.trim();
}

/** A content hash within the exact scope, never the content itself. */
export function memoryTombstoneKey(projectId: string | null, text: string, address: ScopeAddress = {}): string {
  const scope = address.scope ?? (projectId ? 'project' : 'personal');
  const key = scope === 'branch' ? address.branch : scope === 'session' ? address.sessionId : scope === 'collection' ? address.collectionId : null;
  return createHash('sha256').update(JSON.stringify([projectId, scope, key, normalizeMemoryText(text)])).digest('hex');
}

export function legacyMemoryTombstoneKey(projectId: string | null, text: string): string {
  return createHash('sha256').update(`${projectId ?? 'personal'}\u0000${evidenceKey(text)}`).digest('hex');
}

/**
 * A safe FTS5 MATCH expression from free text: every term quoted so operators cannot be injected.
 * `all` joins with AND; `any` with OR, for a natural-language question where no row holds every word.
 */
export function memoryMatchQuery(terms: string[], mode: 'all' | 'any'): string | null {
  const quoted = terms.filter((t) => t.length > 1).slice(0, 12).map((t) => `"${t.replace(/"/g, '""')}"`);
  if (!quoted.length) return null;
  return quoted.join(mode === 'all' ? ' ' : ' OR ');
}

export type StoredTurnRecord = TurnRecord & { userItemId?: string; turnItemId?: string };

export interface AnalyticsExecutionMeta {
  version: number;
  classifierVersion: number;
  backfilled: Record<string, number>;
  migratedFromJsonl?: boolean;
}

export interface AnalyticsRetentionPolicy {
  maxRecords: number;
  maxDays: number;
}

export interface AnalyticsExecutionQueryParams {
  ids?: string[];
  signature?: string;
  sessionId?: string;
  days?: number;
  limit?: number;
  nowMs: number;
}

export interface AnalyticsOpenResult {
  available: true;
  meta: AnalyticsExecutionMeta;
  executionCount: number;
  turnCount: number;
  retainedFirstTs: number | null;
  pruned: number;
  reclassified: number;
  turns: StoredTurnRecord[];
  /** Populated when `executionCount <= eagerLimit`; `null` when deferred to keep cold-boot RSS low. */
  records: ExecutionRecord[] | null;
}

export interface AnalyticsMigrateResult extends Omit<AnalyticsOpenResult, 'available'> {
  importedExecutions: number;
  importedTurns: number;
  skippedLines: number;
}

/* ------------------------------------------------------------------ */
/* Request / Response operation map                                   */
/* ------------------------------------------------------------------ */

export interface SqliteOpMap {
  health: {
    params: Record<string, never>;
    result: { ok: true; sqliteAvailable: boolean; openDbs: string[]; uptimeMs: number };
  };
  close: {
    params: Record<string, never>;
    result: { ok: true; closedDbs: string[] };
  };

  /* Search DB operations */
  'search.open': {
    params: { dbPath: string; initialMeta: SearchMetaRow[] };
    result: { available: true; existingMeta: SearchMetaRow[] };
  };
  'search.close': {
    params: { dbPath: string };
    result: { closed: boolean };
  };
  'search.syncMeta': {
    params: { dbPath: string; upsert: SearchMetaRow[]; removeIds: string[] };
    result: { ok: true };
  };
  'search.upsertItems': {
    params: { dbPath: string; sessionId: string; items: SearchIndexedItem[] };
    result: { ok: true };
  };
  'search.replaceSessionItems': {
    params: { dbPath: string; sessionId: string; items: SearchIndexedItem[]; coverage: SearchFileCoverage };
    result: { ok: true };
  };
  'search.getFileCoverage': {
    params: { dbPath: string; sessionId: string };
    result: SearchFileCoverage | null;
  };
  'search.setFileCoverage': {
    params: { dbPath: string; sessionId: string; mtime: number; size: number };
    result: { ok: true };
  };
  'search.deleteFileCoverage': {
    params: { dbPath: string; sessionId: string };
    result: { ok: true };
  };
  'search.listCoveredSessions': {
    params: { dbPath: string };
    result: { sessionIds: string[] };
  };
  'search.dropSession': {
    params: { dbPath: string; sessionId: string };
    result: { ok: true };
  };
  'search.query': {
    params: {
      dbPath: string;
      match: string;
      sessionIds: string[];
      category: SearchCategory;
      limit: number;
    };
    result: {
      metaRows: Array<{ sessionId: string; snip: string }>;
      bodyRows: Array<{ sessionId: string; itemId: string; kind: SearchResult['kind']; ts: number; snip: string }>;
    };
  };
  'search.recall': {
    params: {
      dbPath: string;
      terms: string[];
      sessionIds: string[];
      limit: number;
      strict: boolean;
    };
    result: { partial: boolean; results: SearchResult[] };
  };

  /* Memory DB operations */
  'memory.open': {
    params: { dbPath: string };
    result: { available: true };
  };
  'memory.close': {
    params: { dbPath: string };
    result: { closed: boolean };
  };
  'memory.get': {
    params: { dbPath: string; id: string; visibility: MemoryVisibility; nowMs: number };
    result: MemoryRecord | null;
  };
  'memory.getAny': {
    params: { dbPath: string; id: string; nowMs: number };
    result: MemoryRecord | null;
  };
  'memory.list': {
    params: { dbPath: string; visibility: MemoryVisibility; filter: MemoryFilter; nowMs: number };
    result: MemoryRecord[];
  };
  'memory.search': {
    params: { dbPath: string; visibility: MemoryVisibility; terms: string[]; filter: MemoryFilter; nowMs: number };
    result: MemorySearchHit[];
  };
  'memory.forSession': {
    params: { dbPath: string; sessionId: string; nowMs: number };
    result: MemoryRecord[];
  };
  'memory.derivedFrom': {
    params: { dbPath: string; recordId: string; nowMs: number };
    result: MemoryRecord[];
  };
  'memory.count': {
    params: { dbPath: string; visibility: MemoryVisibility };
    result: number;
  };
  'memory.isTombstoned': {
    params: { dbPath: string; projectId: string | null; text: string; address: ScopeAddress };
    result: boolean;
  };
  'memory.captureLocalTurn': {
    params: {
      dbPath: string;
      projectId: string;
      sessionId: string;
      inputId: string;
      input: { kind: 'lesson' | 'episode'; title: string; text: string; branch?: string; sources: EvidenceSource[] };
      nowMs: number;
    };
    result: MemoryRecord | null;
  };
  'memory.dropLocalTurnReceipts': {
    params: { dbPath: string; sessionId: string };
    result: { ok: true };
  };
  'memory.create': {
    params: { dbPath: string; projectId: string | null; input: MemoryRecordInput; origin: string; nowMs: number };
    result: MemoryRecord | null;
  };
  'memory.update': {
    params: {
      dbPath: string;
      id: string;
      patch: { title?: string; text?: string; sources?: EvidenceSource[]; expiresAt?: string | null; confidence?: MemoryRecord['confidence'] };
      actor: string;
      nowMs: number;
    };
    result: MemoryRecord | null;
  };
  'memory.transition': {
    params: {
      dbPath: string;
      id: string;
      to: MemoryState;
      actor: 'human' | 'agent';
      opts: { verification?: MemoryVerification; supersededBy?: string; by?: string };
      nowMs: number;
    };
    result: MemoryRecord;
  };
  'memory.forgetWithDerived': {
    params: { dbPath: string; id: string; actor: string; nowMs: number };
    result: { forgotten: boolean; derived: number };
  };
  'memory.retireWikiPromotions': {
    params: { dbPath: string; projectId: string; pageId: string; nowMs: number };
    result: { ok: true };
  };
  'memory.purge': {
    params: { dbPath: string; ids: string[]; actor: string; reason: string; nowMs: number };
    result: number;
  };
  'memory.importRecords': {
    params: { dbPath: string; projectId: string; records: MemoryRecord[]; actor: string; nowMs: number };
    result: { imported: number; skipped: number };
  };
  'memory.removeCollection': {
    params: { dbPath: string; collectionId: string; actor: string; nowMs: number };
    result: number;
  };
  'memory.audit': {
    params: { dbPath: string; entry: Omit<IntelligenceAuditEntry, 'at'>; nowMs: number };
    result: { ok: true };
  };
  'memory.auditTrail': {
    params: { dbPath: string; projectId: string; limit: number };
    result: IntelligenceAuditEntry[];
  };

  /* Analytics executions DB operations */
  'analytics.open': {
    params: {
      dbPath: string;
      nowMs: number;
      retention: AnalyticsRetentionPolicy;
      classifierVersion: number;
      eagerLimit: number;
    };
    result: AnalyticsOpenResult;
  };
  'analytics.close': {
    params: { dbPath: string };
    result: { closed: boolean };
  };
  'analytics.migrateJsonl': {
    params: {
      dbPath: string;
      jsonlPath: string;
      metaPath?: string;
      nowMs: number;
      retention: AnalyticsRetentionPolicy;
      classifierVersion: number;
      eagerLimit: number;
    };
    result: AnalyticsMigrateResult;
  };
  'analytics.appendBatch': {
    params: {
      dbPath: string;
      executions: ExecutionRecord[];
      turns: StoredTurnRecord[];
    };
    result: { insertedExecutions: number; upsertedTurns: number };
  };
  'analytics.setBackfilled': {
    params: { dbPath: string; sessionId: string; count: number };
    result: { ok: true };
  };
  'analytics.query': {
    params: { dbPath: string } & AnalyticsExecutionQueryParams;
    result: { records: ExecutionRecord[] };
  };
  'analytics.loadAll': {
    params: { dbPath: string };
    result: { records: ExecutionRecord[]; turns: StoredTurnRecord[]; retainedFirstTs: number | null };
  };
}

export type SqliteOp = keyof SqliteOpMap;

export type SqliteRequest<K extends SqliteOp = SqliteOp> = {
  [P in K]: {
    id: number;
    op: P;
    priority: SqlitePriority;
    params: SqliteOpMap[P]['params'];
  };
}[K];

export type SqliteResponseSuccess<K extends SqliteOp = SqliteOp> = {
  id: number;
  ok: true;
  durationMs: number;
  result: SqliteOpMap[K]['result'];
};

export interface SqliteResponseError {
  id: number;
  ok: false;
  durationMs: number;
  code: SqliteErrorCode;
  message: string;
}

export type SqliteResponse<K extends SqliteOp = SqliteOp> =
  | SqliteResponseSuccess<K>
  | SqliteResponseError;

export interface SqliteWorkerReadyMessage {
  type: 'ready';
  sqliteAvailable: boolean;
}

export type SqliteWorkerOutboundMessage =
  | SqliteWorkerReadyMessage
  | SqliteResponse;

export interface SqliteWorkerData {
  entryUrl?: string;
  simulateUnavailable?: boolean;
}

export function isWorkerReadyMessage(message: unknown): message is SqliteWorkerReadyMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'ready' &&
    'sqliteAvailable' in message &&
    typeof message.sqliteAvailable === 'boolean'
  );
}

export function isWorkerResponseMessage(message: unknown): message is SqliteResponse {
  return (
    typeof message === 'object' &&
    message !== null &&
    'id' in message &&
    typeof message.id === 'number' &&
    'ok' in message &&
    typeof message.ok === 'boolean' &&
    'durationMs' in message &&
    typeof message.durationMs === 'number'
  );
}

export type { MemoryKind };
