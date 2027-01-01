/** The SQLite worker's memory part: owns `intelligence/memory.db` connections and handles every `memory.*` request. */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_EPISODE_TTL_DAYS,
  MEMORY_KINDS,
  VERIFICATION_METHODS,
  isExpired,
  isMemoryScope,
  isMemoryState,
  isMemoryType,
  isRecallableState,
  transitionProblem,
  type EvidenceSource,
  type IntelligenceAuditEntry,
  type MemoryKind,
  type MemoryRecord,
  type MemoryRecordInput,
  type MemoryScope,
  type MemoryState,
  type MemoryVerification
} from '../../shared/intelligence';
import {
  LOCAL_LEARNING_ORIGIN,
  legacyMemoryTombstoneKey,
  memoryMatchQuery,
  memoryTombstoneKey,
  normalizeMemoryText,
  type MemoryFilter,
  type MemorySearchHit,
  type MemoryVisibility,
  type ScopeAddress,
  type SqliteOp,
  type SqliteOpMap
} from './protocol';
import { castRows, checkpointAndClose, normalizeDbPath, requireSqlite, tryClose, tryExec, type Database } from './worker-db';

const MAX_TITLE = 200;
const MAX_TEXT = 8_000;
const MAX_SOURCES = 24;
const MAX_AUDIT_ROWS = 4_000;
const MAX_LIST = 500;
const MAX_LOCAL_TURNS_PER_SESSION = 12;

interface MemoryRow {
  id: string;
  projectId: string | null;
  type: string;
  kind: string;
  scope: string;
  state: string;
  title: string;
  text: string;
  branch: string | null;
  sessionId: string | null;
  collectionId: string | null;
  origin: string;
  confidence: string | null;
  data: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

interface MemoryRowData {
  sources?: EvidenceSource[];
  verification?: MemoryVerification;
  supersedes?: string[];
  supersededBy?: string;
  promotedFrom?: MemoryRecord['promotedFrom'];
}

export const memoryDbs = new Map<string, Database>();

function clip(value: string, max: number): string {
  const text = value.replace(/\u0000/g, '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function cleanSources(sources: EvidenceSource[] | undefined): EvidenceSource[] {
  const out: EvidenceSource[] = [];
  const seen = new Set<string>();
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s || typeof s.ref !== 'string' || !s.ref.trim() || typeof s.type !== 'string') continue;
    const key = `${s.type}\u0000${s.ref}\u0000${s.revision ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      type: s.type,
      ref: clip(s.ref, 400),
      ...(typeof s.note === 'string' && s.note ? { note: clip(s.note, 300) } : {}),
      ...(typeof s.revision === 'string' && s.revision ? { revision: clip(s.revision, 80) } : {}),
      ...(typeof s.projectId === 'string' && s.projectId ? { projectId: s.projectId } : {})
    });
    if (out.length >= MAX_SOURCES) break;
  }
  return out;
}

function openMemoryDb(dbPath: string): Database {
  const key = normalizeDbPath(dbPath);
  const existing = memoryDbs.get(key);
  if (existing) return existing;
  const Ctor = requireSqlite();
  mkdirSync(path.dirname(key), { recursive: true });
  const db = new Ctor(key);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    // A forgotten record's bytes are overwritten, not left in a free page.
    db.exec('PRAGMA secure_delete = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        rowid INTEGER PRIMARY KEY,
        id TEXT UNIQUE NOT NULL,
        projectId TEXT,
        type TEXT NOT NULL,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        branch TEXT,
        sessionId TEXT,
        collectionId TEXT,
        origin TEXT NOT NULL,
        confidence TEXT,
        data TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        expiresAt TEXT
      );
      CREATE INDEX IF NOT EXISTS records_project ON records(projectId, scope, state);
      CREATE INDEX IF NOT EXISTS records_session ON records(sessionId);
      CREATE INDEX IF NOT EXISTS records_collection ON records(collectionId);
      CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
        title, text, content='records', content_rowid='rowid', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
        INSERT INTO records_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
        INSERT INTO records_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
      END;
      CREATE TABLE IF NOT EXISTS tombstones (
        key TEXT PRIMARY KEY,
        at TEXT NOT NULL
      );
      -- A content-free source receipt survives Forget; replays and edits can't recreate the turn's note.
      CREATE TABLE IF NOT EXISTS local_turns (
        sessionId TEXT NOT NULL,
        inputId TEXT NOT NULL,
        PRIMARY KEY(sessionId, inputId)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        projectId TEXT,
        ref TEXT,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_project ON audit(projectId, id);
    `);
    // SQLite's PRAGMA doesn't by itself remove old terms from FTS segment data.
    db.exec("INSERT INTO records_fts(records_fts, rank) VALUES ('secure-delete', 1)");
    memoryDbs.set(key, db);
    return db;
  } catch (error) {
    tryClose(db);
    throw error;
  }
}

function closeMemoryDb(dbPath: string): { closed: boolean } {
  const key = normalizeDbPath(dbPath);
  const db = memoryDbs.get(key);
  if (!db) return { closed: false };
  memoryDbs.delete(key);
  checkpointAndClose(db);
  return { closed: true };
}

function memoryVisible(v: MemoryVisibility, alias = ''): { sql: string; args: Array<string | number> } {
  const c = alias ? `${alias}.` : '';
  const parts: string[] = [`(${c}scope = 'project' AND ${c}projectId = ?)`];
  const args: Array<string | number> = [v.projectId];
  if (v.branch) {
    parts.push(`(${c}scope = 'branch' AND ${c}projectId = ? AND ${c}branch = ?)`);
    args.push(v.projectId, v.branch);
  }
  if (v.sessionId) {
    parts.push(`(${c}scope = 'session' AND ${c}projectId = ? AND ${c}sessionId = ?)`);
    args.push(v.projectId, v.sessionId);
  }
  if (v.collectionIds.length) {
    const authors = v.collectionProjects
      ? ` AND EXISTS (SELECT 1 FROM json_each(?) grants JOIN json_each(grants.value) authors WHERE grants.key = ${c}collectionId AND authors.value = ${c}projectId)`
      : '';
    parts.push(`(${c}scope = 'collection' AND ${c}collectionId IN (${v.collectionIds.map(() => '?').join(',')})${authors})`);
    args.push(...v.collectionIds);
    if (v.collectionProjects) args.push(JSON.stringify(v.collectionProjects));
  }
  if (v.personal) parts.push(`(${c}scope = 'personal')`);
  const local = v.excludeLocalLearning ? ` AND ${c}origin <> '${LOCAL_LEARNING_ORIGIN}'` : '';
  return { sql: `(${parts.join(' OR ')})${local}`, args };
}

function memoryFilterSql(filter: MemoryFilter, nowMs: number, alias = ''): { sql: string; args: Array<string | number> } {
  const c = alias ? `${alias}.` : '';
  const parts: string[] = [];
  const args: Array<string | number> = [];
  const inList = (column: string, values: readonly string[] | undefined): void => {
    if (!values?.length) return;
    parts.push(`${c}${column} IN (${values.map(() => '?').join(',')})`);
    args.push(...values);
  };
  inList('state', filter.states);
  inList('type', filter.types);
  inList('scope', filter.scopes);
  if (filter.localLearningFrom) {
    parts.push(`${c}origin = '${LOCAL_LEARNING_ORIGIN}' AND ${c}sessionId IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(filter.localLearningFrom));
  }
  if (!filter.includeExpired) {
    parts.push(`(${c}expiresAt IS NULL OR ${c}expiresAt > ?)`);
    args.push(new Date(nowMs).toISOString());
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', args };
}

function memoryToParams(record: MemoryRecord): Array<string | null> {
  const data: MemoryRowData = {
    sources: record.sources,
    ...(record.verification ? { verification: record.verification } : {}),
    ...(record.supersedes?.length ? { supersedes: record.supersedes } : {}),
    ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
    ...(record.promotedFrom ? { promotedFrom: record.promotedFrom } : {})
  };
  return [
    record.id,
    record.projectId,
    record.type,
    record.kind,
    record.scope,
    record.state,
    record.title,
    record.text,
    record.branch ?? null,
    record.sessionId ?? null,
    record.collectionId ?? null,
    record.origin,
    record.confidence ?? null,
    JSON.stringify(data),
    record.createdAt,
    record.updatedAt,
    record.expiresAt ?? null
  ];
}

function memoryToRecord(row: MemoryRow, nowMs: number): MemoryRecord {
  let data: MemoryRowData = {};
  try {
    data = JSON.parse(row.data) as MemoryRowData;
  } catch {
    data = {};
  }
  const record: MemoryRecord = {
    id: row.id,
    projectId: row.projectId,
    type: isMemoryType(row.type) ? row.type : 'episodic',
    kind: (MEMORY_KINDS as readonly string[]).includes(row.kind) ? (row.kind as MemoryKind) : 'note',
    scope: isMemoryScope(row.scope) ? row.scope : 'project',
    state: isMemoryState(row.state) ? row.state : 'candidate',
    title: row.title,
    text: row.text,
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.collectionId ? { collectionId: row.collectionId } : {}),
    sources: Array.isArray(data.sources) ? data.sources : [],
    origin: row.origin,
    ...(row.confidence === 'low' || row.confidence === 'medium' || row.confidence === 'high' ? { confidence: row.confidence } : {}),
    ...(data.verification ? { verification: data.verification } : {}),
    ...(data.supersedes?.length ? { supersedes: data.supersedes } : {}),
    ...(data.supersededBy ? { supersededBy: data.supersededBy } : {}),
    ...(data.promotedFrom ? { promotedFrom: data.promotedFrom } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {})
  };
  if (record.state !== 'expired' && isExpired(record, nowMs) && record.state !== 'revoked' && record.state !== 'rejected') {
    record.state = 'expired';
  }
  return record;
}

function memoryTx<T>(db: Database, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    tryExec(db, 'ROLLBACK');
    throw error;
  }
}

function memoryGetAny(db: Database, id: string, nowMs: number): MemoryRecord | null {
  const row = db.prepare('SELECT * FROM records WHERE id = ?').get(id) as MemoryRow | undefined;
  return row ? memoryToRecord(row, nowMs) : null;
}

function memoryDerivedFrom(db: Database, recordId: string, nowMs: number): MemoryRecord[] {
  if (!/^mem_[0-9a-z]+$/.test(recordId)) return [];
  const rows = castRows<MemoryRow>(db.prepare('SELECT * FROM records WHERE data LIKE ?').all(`%"recordId":"${recordId}"%`));
  return rows.map((row) => memoryToRecord(row, nowMs)).filter((r) => r.promotedFrom?.recordId === recordId);
}

function memoryIsTombstoned(db: Database, projectId: string | null, text: string, address: ScopeAddress = {}): boolean {
  const legacy = legacyMemoryTombstoneKey(projectId, text);
  return !!db.prepare('SELECT 1 FROM tombstones WHERE key IN (?, ?)').get(memoryTombstoneKey(projectId, text, address), legacy);
}

function memoryWriteTombstone(db: Database, record: MemoryRecord, nowMs: number): void {
  db.prepare('INSERT OR REPLACE INTO tombstones(key, at) VALUES (?, ?)').run(
    memoryTombstoneKey(record.projectId, record.text, record),
    new Date(nowMs).toISOString()
  );
}

function memoryAudit(db: Database, entry: Omit<IntelligenceAuditEntry, 'at'>, nowMs: number): boolean {
  try {
    db.prepare('INSERT INTO audit(at, action, actor, projectId, ref, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
      new Date(nowMs).toISOString(),
      entry.action,
      entry.actor,
      entry.projectId ?? null,
      entry.ref ?? null,
      entry.detail ? clip(entry.detail, 300) : null
    );
    db.prepare('DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?').run(MAX_AUDIT_ROWS);
    return true;
  } catch {
    return false;
  }
}

function memoryWriteRow(db: Database, record: MemoryRecord): MemoryRecord {
  const params = memoryToParams(record);
  db.prepare(
    `UPDATE records SET projectId = ?, type = ?, kind = ?, scope = ?, state = ?, title = ?, text = ?, branch = ?, sessionId = ?, collectionId = ?, origin = ?, confidence = ?, data = ?, createdAt = ?, updatedAt = ?, expiresAt = ?
     WHERE id = ?`
  ).run(...params.slice(1), record.id);
  return record;
}

function memoryRevokeDerived(db: Database, id: string, actor: string, nowMs: number): void {
  const drop = db.prepare('DELETE FROM records WHERE id = ?');
  for (const copy of memoryDerivedFrom(db, id, nowMs)) {
    drop.run(copy.id);
    memoryAudit(db, { action: 'memory.revoke-derived', actor, projectId: copy.projectId ?? undefined, ref: copy.id }, nowMs);
  }
}

function memoryFindTwin(
  db: Database,
  projectId: string | null,
  scope: MemoryScope,
  text: string,
  input: MemoryRecordInput,
  local: boolean,
  nowMs: number
): MemoryRecord | null {
  const key = normalizeMemoryText(text);
  const branch = scope === 'branch' ? input.branch ?? null : null;
  const session = scope === 'session' || input.kind === 'episode' || local ? input.sessionId ?? null : null;
  const collection = scope === 'collection' ? input.collectionId ?? null : null;
  const rows = castRows<MemoryRow>(
    db
      .prepare(
        `SELECT * FROM records
         WHERE scope = ? AND projectId IS ? AND type = ? AND kind = ? AND state NOT IN ('revoked', 'rejected', 'superseded', 'expired')
           AND (expiresAt IS NULL OR expiresAt > ?)
           AND (? IS NULL OR branch = ?) AND (? IS NULL OR collectionId = ?)
           ${session ? 'AND sessionId = ?' : ''}
           AND origin ${local ? '=' : '<>'} '${LOCAL_LEARNING_ORIGIN}'
         ORDER BY updatedAt DESC LIMIT 400`
      )
      .all(
        scope,
        projectId,
        input.type,
        input.kind ?? 'note',
        new Date(nowMs).toISOString(),
        branch,
        branch,
        collection,
        collection,
        ...(session ? [session] : [])
      )
  );
  for (const row of rows) {
    if (normalizeMemoryText(row.text) !== key) continue;
    const record = memoryToRecord(row, nowMs);
    const from = record.promotedFrom;
    const source = input.promotedFrom;
    if (from?.projectId !== source?.projectId || from?.recordId !== source?.recordId || from?.pageId !== source?.pageId) continue;
    if (source && (record.title !== clip(input.title, MAX_TITLE) || record.text !== text)) continue;
    return record;
  }
  return null;
}

function memoryTransition(
  db: Database,
  id: string,
  to: MemoryState,
  actor: 'human' | 'agent',
  opts: { verification?: MemoryVerification; supersededBy?: string; by?: string },
  nowMs: number,
  inTransaction = false
): MemoryRecord {
  const current = memoryGetAny(db, id, nowMs);
  if (!current) throw new Error('No such memory record.');
  if (!isMemoryState(to)) throw new Error('Unknown memory state.');
  if (opts.verification && (to !== 'verified' || !VERIFICATION_METHODS.includes(opts.verification.method))) {
    throw new Error('Invalid verification for this transition.');
  }
  if (
    actor === 'agent' &&
    (to === 'active' ||
      current.scope === 'collection' ||
      current.scope === 'personal' ||
      current.origin === 'human' ||
      current.verification?.method === 'human-review')
  ) {
    throw new Error('Only the user can change that authority or scope.');
  }
  const candidate: MemoryRecord = opts.verification ? { ...current, verification: opts.verification } : current;
  const problem = transitionProblem(candidate, to, actor);
  if (problem) throw new Error(problem);
  const next: MemoryRecord = { ...candidate, state: to, updatedAt: new Date(nowMs).toISOString() };
  if (to === 'superseded' && opts.supersededBy) next.supersededBy = opts.supersededBy;
  if (to === 'verified') delete next.expiresAt;
  if (current.state === 'expired' && to !== 'revoked') delete next.expiresAt;
  if (to === 'expired') next.expiresAt = next.updatedAt;
  const apply = (): void => {
    if (next.promotedFrom && to === 'revoked') db.prepare('DELETE FROM records WHERE id = ?').run(id);
    else memoryWriteRow(db, next);
    if (to === 'rejected' || to === 'revoked') memoryWriteTombstone(db, next, nowMs);
    if (to === 'uncertain' || to === 'rejected' || to === 'revoked' || to === 'expired' || to === 'superseded') {
      memoryRevokeDerived(db, id, actor, nowMs);
    }
  };
  if (inTransaction) apply();
  else memoryTx(db, apply);
  memoryAudit(
    db,
    {
      action: `memory.${to}`,
      actor: opts.by ?? actor,
      projectId: next.projectId ?? undefined,
      ref: id,
      detail: `${current.state} → ${to}${opts.verification ? ` (${opts.verification.method})` : ''}`
    },
    nowMs
  );
  return next;
}

function memoryCreate(
  db: Database,
  projectId: string | null,
  input: MemoryRecordInput,
  origin: string,
  nowMs: number,
  inTransaction = false
): MemoryRecord | null {
  const title = clip(input.title, MAX_TITLE);
  const text = clip(input.text, MAX_TEXT);
  if (!title || !text) throw new Error('A memory record needs a title and text.');
  if (!isMemoryType(input.type)) throw new Error('Unknown memory type.');
  const scope: MemoryScope = input.scope ?? 'project';
  if (!isMemoryScope(scope)) throw new Error('Unknown memory scope.');
  if (scope === 'personal') projectId = null;
  else if (!projectId) throw new Error('Only personal records exist without a project.');
  if (scope === 'collection' && !input.collectionId) throw new Error('A collection record needs its collection.');
  if (scope === 'branch' && !input.branch) throw new Error('A branch record needs its branch.');
  if (scope === 'session' && !input.sessionId) throw new Error('A session record needs its session.');
  const state: MemoryState = input.state ?? 'candidate';
  if (!isMemoryState(state)) throw new Error('Unknown memory state.');
  if (state === 'verified' && (!input.verification || !VERIFICATION_METHODS.includes(input.verification.method))) {
    throw new Error('A verified record needs recorded verification.');
  }
  if (
    origin.startsWith('agent:') &&
    (state === 'active' ||
      state === 'verified' ||
      input.verification ||
      scope === 'collection' ||
      scope === 'personal' ||
      input.type === 'preference')
  ) {
    throw new Error('An agent capture cannot assert verified authority or create shared or personal memory.');
  }
  if (memoryIsTombstoned(db, projectId, text, { ...input, scope })) return null;
  const kind: MemoryKind = input.kind && (MEMORY_KINDS as readonly string[]).includes(input.kind) ? input.kind : 'note';
  const stamp = new Date(nowMs).toISOString();
  const sources = cleanSources(input.sources);
  const twin = memoryFindTwin(db, projectId, scope, text, { ...input, kind }, origin === LOCAL_LEARNING_ORIGIN, nowMs);
  if (twin) {
    if (origin.startsWith('agent:') && (twin.origin === 'human' || twin.verification?.method === 'human-review')) return twin;
    const merged = cleanSources([...twin.sources, ...sources]);
    if (origin === 'human' && input.verification?.method === 'human-review' && twin.state !== 'verified') {
      const reviewed = memoryTransition(db, twin.id, 'verified', 'human', { verification: input.verification }, nowMs, inTransaction);
      return memoryWriteRow(db, { ...reviewed, sources: merged });
    }
    return memoryWriteRow(db, { ...twin, sources: merged, updatedAt: stamp });
  }
  const expiresAt =
    input.expiresAt ??
    (input.type === 'episodic' && state !== 'verified'
      ? new Date(nowMs + DEFAULT_EPISODE_TTL_DAYS * 86_400_000).toISOString()
      : undefined);
  const record: MemoryRecord = {
    id: `mem_${nowMs.toString(36)}${randomBytes(5).toString('hex')}`,
    projectId,
    type: input.type,
    kind,
    scope,
    state,
    title,
    text,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(scope === 'collection' && input.collectionId ? { collectionId: input.collectionId } : {}),
    sources,
    origin,
    ...(input.confidence ? { confidence: input.confidence } : {}),
    ...(input.verification ? { verification: input.verification } : {}),
    ...(input.supersedes?.length ? { supersedes: input.supersedes.slice(0, 12) } : {}),
    ...(input.promotedFrom ? { promotedFrom: input.promotedFrom } : {}),
    createdAt: stamp,
    updatedAt: stamp,
    ...(expiresAt ? { expiresAt } : {})
  };
  db.prepare(
    `INSERT INTO records(id, projectId, type, kind, scope, state, title, text, branch, sessionId, collectionId, origin, confidence, data, createdAt, updatedAt, expiresAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(...memoryToParams(record));
  return record;
}

export function handleMemoryOp<K extends Extract<SqliteOp, `memory.${string}`>>(
  op: K,
  params: SqliteOpMap[K]['params']
): SqliteOpMap[K]['result'] {
  switch (op) {
    case 'memory.open': {
      const p = params as SqliteOpMap['memory.open']['params'];
      openMemoryDb(p.dbPath);
      return { available: true } as SqliteOpMap[K]['result'];
    }
    case 'memory.close': {
      const p = params as SqliteOpMap['memory.close']['params'];
      return closeMemoryDb(p.dbPath) as SqliteOpMap[K]['result'];
    }
    case 'memory.get': {
      const p = params as SqliteOpMap['memory.get']['params'];
      const db = openMemoryDb(p.dbPath);
      const scope = memoryVisible(p.visibility);
      const row = db.prepare(`SELECT * FROM records WHERE id = ? AND ${scope.sql}`).get(p.id, ...scope.args) as MemoryRow | undefined;
      return (row ? memoryToRecord(row, p.nowMs) : null) as SqliteOpMap[K]['result'];
    }
    case 'memory.getAny': {
      const p = params as SqliteOpMap['memory.getAny']['params'];
      const db = openMemoryDb(p.dbPath);
      return memoryGetAny(db, p.id, p.nowMs) as SqliteOpMap[K]['result'];
    }
    case 'memory.list': {
      const p = params as SqliteOpMap['memory.list']['params'];
      const db = openMemoryDb(p.dbPath);
      const scope = memoryVisible(p.visibility);
      const extra = memoryFilterSql(p.filter, p.nowMs);
      const limit = Math.max(1, Math.min(p.filter.limit ?? 200, MAX_LIST));
      const rows = castRows<MemoryRow>(
        db
          .prepare(`SELECT * FROM records WHERE ${scope.sql}${extra.sql} ORDER BY updatedAt DESC LIMIT ?`)
          .all(...scope.args, ...extra.args, limit)
      );
      return rows.map((row) => memoryToRecord(row, p.nowMs)) as SqliteOpMap[K]['result'];
    }
    case 'memory.search': {
      const p = params as SqliteOpMap['memory.search']['params'];
      const db = openMemoryDb(p.dbPath);
      const scope = memoryVisible(p.visibility, 'r');
      const extra = memoryFilterSql(p.filter, p.nowMs, 'r');
      const limit = Math.max(1, Math.min(p.filter.limit ?? 12, 60));
      const run = (mode: 'all' | 'any'): Array<MemoryRow & { rank: number; snip: string }> => {
        const match = memoryMatchQuery(p.terms, mode);
        if (!match) return [];
        const query = p.filter.localLearningFrom ? `text : (${match})` : match;
        return castRows<MemoryRow & { rank: number; snip: string }>(
          db
            .prepare(
              `SELECT r.*, bm25(records_fts, 4.0, 1.0) AS rank, snippet(records_fts, 1, char(1), char(2), char(8230), 24) AS snip
               FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
               WHERE records_fts MATCH ? AND ${scope.sql}${extra.sql}
               ORDER BY rank LIMIT ?`
            )
            .all(query, ...scope.args, ...extra.args, limit)
        );
      };
      let partial = false;
      let rows = run('all');
      if (!rows.length && p.terms.length > 1 && !p.filter.localLearningFrom) {
        rows = run('any');
        partial = rows.length > 0;
      }
      if (!rows.length) return [] as SqliteOpMap[K]['result'];
      const best = Math.min(...rows.map((r) => r.rank));
      const worst = Math.max(...rows.map((r) => r.rank));
      const hits: MemorySearchHit[] = rows.map((row) => ({
        record: memoryToRecord(row, p.nowMs),
        score: (worst === best ? 1 : 0.4 + 0.6 * ((worst - row.rank) / (worst - best))) * (partial ? 0.6 : 1),
        snippet: row.snip,
        partial
      }));
      return hits as SqliteOpMap[K]['result'];
    }
    case 'memory.forSession': {
      const p = params as SqliteOpMap['memory.forSession']['params'];
      const db = openMemoryDb(p.dbPath);
      const rows = castRows<MemoryRow>(db.prepare('SELECT * FROM records WHERE sessionId = ?').all(p.sessionId));
      return rows.map((row) => memoryToRecord(row, p.nowMs)) as SqliteOpMap[K]['result'];
    }
    case 'memory.derivedFrom': {
      const p = params as SqliteOpMap['memory.derivedFrom']['params'];
      const db = openMemoryDb(p.dbPath);
      return memoryDerivedFrom(db, p.recordId, p.nowMs) as SqliteOpMap[K]['result'];
    }
    case 'memory.count': {
      const p = params as SqliteOpMap['memory.count']['params'];
      const db = openMemoryDb(p.dbPath);
      const scope = memoryVisible(p.visibility);
      const row = db.prepare(`SELECT COUNT(*) AS n FROM records WHERE ${scope.sql}`).get(...scope.args) as { n: number };
      return row.n as SqliteOpMap[K]['result'];
    }
    case 'memory.isTombstoned': {
      const p = params as SqliteOpMap['memory.isTombstoned']['params'];
      const db = openMemoryDb(p.dbPath);
      return memoryIsTombstoned(db, p.projectId, p.text, p.address) as SqliteOpMap[K]['result'];
    }
    case 'memory.captureLocalTurn': {
      const p = params as SqliteOpMap['memory.captureLocalTurn']['params'];
      const db = openMemoryDb(p.dbPath);
      const created = memoryTx(db, () => {
        const inserted = db
          .prepare(
            `INSERT OR IGNORE INTO local_turns(sessionId, inputId)
             SELECT ?, ? WHERE (SELECT COUNT(*) FROM local_turns WHERE sessionId = ?) < ?`
          )
          .run(p.sessionId, p.inputId, p.sessionId, MAX_LOCAL_TURNS_PER_SESSION);
        if (!inserted.changes) return null;
        return memoryCreate(
          db,
          p.projectId,
          {
            ...p.input,
            type: 'episodic',
            scope: 'project',
            state: p.input.kind === 'lesson' ? 'candidate' : 'captured',
            sessionId: p.sessionId
          },
          LOCAL_LEARNING_ORIGIN,
          p.nowMs,
          true
        );
      });
      return created as SqliteOpMap[K]['result'];
    }
    case 'memory.dropLocalTurnReceipts': {
      const p = params as SqliteOpMap['memory.dropLocalTurnReceipts']['params'];
      const db = openMemoryDb(p.dbPath);
      db.prepare('DELETE FROM local_turns WHERE sessionId = ?').run(p.sessionId);
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'memory.create': {
      const p = params as SqliteOpMap['memory.create']['params'];
      const db = openMemoryDb(p.dbPath);
      return memoryCreate(db, p.projectId, p.input, p.origin, p.nowMs) as SqliteOpMap[K]['result'];
    }
    case 'memory.update': {
      const p = params as SqliteOpMap['memory.update']['params'];
      const db = openMemoryDb(p.dbPath);
      const current = memoryGetAny(db, p.id, p.nowMs);
      if (!current) return null as SqliteOpMap[K]['result'];
      const next: MemoryRecord = { ...current, updatedAt: new Date(p.nowMs).toISOString() };
      if (p.patch.title !== undefined) {
        const title = clip(p.patch.title, MAX_TITLE);
        if (!title) throw new Error('A memory record needs a title.');
        next.title = title;
      }
      if (p.patch.text !== undefined) {
        const text = clip(p.patch.text, MAX_TEXT);
        if (!text) throw new Error('A memory record needs text.');
        if (text !== current.text) {
          if (!isRecallableState(current.state)) throw new Error('Only a live record can be edited.');
          if (memoryIsTombstoned(db, current.projectId, text, current)) throw new Error('That text was forgotten or rejected.');
          delete next.verification;
          if (next.state === 'verified' || next.state === 'active') next.state = 'candidate';
        }
        next.text = text;
      }
      if (p.patch.sources) next.sources = cleanSources(p.patch.sources);
      if (p.patch.confidence) next.confidence = p.patch.confidence;
      if (p.patch.expiresAt === null) delete next.expiresAt;
      else if (p.patch.expiresAt) next.expiresAt = p.patch.expiresAt;
      memoryTx(db, () => {
        memoryWriteRow(db, next);
        if (current.text !== next.text || current.title !== next.title) {
          memoryRevokeDerived(db, current.id, p.actor, p.nowMs);
        }
      });
      memoryAudit(db, { action: 'memory.update', actor: p.actor, projectId: next.projectId ?? undefined, ref: p.id }, p.nowMs);
      return next as SqliteOpMap[K]['result'];
    }
    case 'memory.transition': {
      const p = params as SqliteOpMap['memory.transition']['params'];
      const db = openMemoryDb(p.dbPath);
      return memoryTransition(db, p.id, p.to, p.actor, p.opts, p.nowMs) as SqliteOpMap[K]['result'];
    }
    case 'memory.forgetWithDerived': {
      const p = params as SqliteOpMap['memory.forgetWithDerived']['params'];
      const db = openMemoryDb(p.dbPath);
      const removed = memoryTx(db, () => {
        const current = memoryGetAny(db, p.id, p.nowMs);
        if (!current) return [];
        const records = [current, ...memoryDerivedFrom(db, p.id, p.nowMs)];
        const drop = db.prepare('DELETE FROM records WHERE id = ?');
        for (const record of records) {
          drop.run(record.id);
          memoryWriteTombstone(db, record, p.nowMs);
        }
        return records;
      });
      for (const record of removed) {
        memoryAudit(
          db,
          { action: 'memory.forget', actor: p.actor, projectId: record.projectId ?? undefined, ref: record.id, detail: `${record.scope} ${record.type}` },
          p.nowMs
        );
      }
      if (removed.length > 0) {
        tryExec(db, 'PRAGMA wal_checkpoint(TRUNCATE)');
      }
      return { forgotten: removed.length > 0, derived: Math.max(0, removed.length - 1) } as SqliteOpMap[K]['result'];
    }
    case 'memory.retireWikiPromotions': {
      const p = params as SqliteOpMap['memory.retireWikiPromotions']['params'];
      const db = openMemoryDb(p.dbPath);
      const copies = db
        .prepare(
          `SELECT id FROM records WHERE scope IN ('collection', 'personal')
           AND json_extract(data, '$.promotedFrom.projectId') = ? AND json_extract(data, '$.promotedFrom.pageId') = ?`
        )
        .all(p.projectId, p.pageId) as Array<{ id: string }>;
      if (copies.length > 0) {
        memoryTx(db, () => {
          const drop = db.prepare('DELETE FROM records WHERE id = ?');
          for (const { id } of copies) drop.run(id);
        });
        memoryAudit(
          db,
          { action: 'promotion.retire-wiki', actor: 'human', projectId: p.projectId, ref: p.pageId, detail: `${copies.length} snapshot(s)` },
          p.nowMs
        );
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'memory.purge': {
      const p = params as SqliteOpMap['memory.purge']['params'];
      const db = openMemoryDb(p.dbPath);
      let removed = 0;
      for (const id of p.ids) {
        const current = memoryGetAny(db, id, p.nowMs);
        if (!current) continue;
        db.prepare('DELETE FROM records WHERE id = ?').run(id);
        removed++;
        memoryAudit(db, { action: 'memory.purge', actor: p.actor, projectId: current.projectId ?? undefined, ref: id, detail: p.reason }, p.nowMs);
      }
      return removed as SqliteOpMap[K]['result'];
    }
    case 'memory.importRecords': {
      const p = params as SqliteOpMap['memory.importRecords']['params'];
      const db = openMemoryDb(p.dbPath);
      let imported = 0;
      let skipped = 0;
      for (const raw of p.records) {
        if (
          !raw ||
          typeof raw.id !== 'string' ||
          !/^mem_[0-9a-z]+$/.test(raw.id) ||
          !isMemoryType(raw.type) ||
          !isMemoryState(raw.state) ||
          !isRecallableState(raw.state) ||
          (raw.scope !== 'project' && (raw.scope !== 'branch' || typeof raw.branch !== 'string' || !raw.branch))
        ) {
          skipped++;
          continue;
        }
        const scope = raw.scope;
        const title = typeof raw.title === 'string' ? clip(raw.title, MAX_TITLE) : '';
        const text = typeof raw.text === 'string' ? clip(raw.text, MAX_TEXT) : '';
        if (!title || !text || db.prepare('SELECT 1 FROM records WHERE id = ?').get(raw.id) || memoryIsTombstoned(db, p.projectId, text, raw)) {
          skipped++;
          continue;
        }
        const stamp = new Date(p.nowMs).toISOString();
        const record: MemoryRecord = {
          id: raw.id,
          projectId: p.projectId,
          type: raw.type,
          kind: (MEMORY_KINDS as readonly string[]).includes(raw.kind) ? raw.kind : 'note',
          scope,
          state: raw.state === 'verified' || raw.state === 'active' ? 'candidate' : raw.state,
          title,
          text,
          ...(scope === 'branch' && raw.branch ? { branch: raw.branch } : {}),
          sources: cleanSources(raw.sources),
          origin: 'import',
          ...(raw.confidence ? { confidence: raw.confidence } : {}),
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : stamp,
          updatedAt: stamp,
          ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {})
        };
        db.prepare(
          `INSERT INTO records(id, projectId, type, kind, scope, state, title, text, branch, sessionId, collectionId, origin, confidence, data, createdAt, updatedAt, expiresAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(...memoryToParams(record));
        imported++;
      }
      memoryAudit(db, { action: 'memory.import', actor: p.actor, projectId: p.projectId, detail: `${imported} imported, ${skipped} skipped` }, p.nowMs);
      return { imported, skipped } as SqliteOpMap[K]['result'];
    }
    case 'memory.removeCollection': {
      const p = params as SqliteOpMap['memory.removeCollection']['params'];
      const db = openMemoryDb(p.dbPath);
      const result = db.prepare("DELETE FROM records WHERE scope = 'collection' AND collectionId = ?").run(p.collectionId);
      const removed = Number(result.changes ?? 0);
      if (removed) {
        memoryAudit(db, { action: 'collection.remove-records', actor: p.actor, ref: p.collectionId, detail: `${removed} record(s)` }, p.nowMs);
      }
      return removed as SqliteOpMap[K]['result'];
    }
    case 'memory.audit': {
      const p = params as SqliteOpMap['memory.audit']['params'];
      const db = openMemoryDb(p.dbPath);
      memoryAudit(db, p.entry, p.nowMs);
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'memory.auditTrail': {
      const p = params as SqliteOpMap['memory.auditTrail']['params'];
      const db = openMemoryDb(p.dbPath);
      const rows = db
        .prepare('SELECT at, action, actor, projectId, ref, detail FROM audit WHERE projectId = ? OR projectId IS NULL ORDER BY id DESC LIMIT ?')
        .all(p.projectId, Math.max(1, Math.min(p.limit, 200))) as Array<{
        at: string;
        action: string;
        actor: string;
        projectId: string | null;
        ref: string | null;
        detail: string | null;
      }>;
      return rows.map((r) => ({
        at: r.at,
        action: r.action,
        actor: r.actor,
        ...(r.projectId ? { projectId: r.projectId } : {}),
        ...(r.ref ? { ref: r.ref } : {}),
        ...(r.detail ? { detail: r.detail } : {})
      })) as SqliteOpMap[K]['result'];
    }
  }
}
