import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BOT_AUDIT_KINDS, BOT_AUDIT_LIMIT, BOT_AUDIT_REASONS, BOT_LIFECYCLE_STATES, BOT_SCHEMA_VERSION, BOT_STOP_REASONS, type BotAuditEvent, type BotErrorCode } from '../../shared/bots';
import { SHARED_SKILL_NAME } from '../../shared/shared-skills';
import { writeJson } from '../util/fs';
import { BOT_STORE_FILENAME } from './private-files';

export class BotFault extends Error {
  constructor(readonly code: BotErrorCode) { super(code); }
}

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const uuid = z.uuidv4();
const version = z.int().min(1);
const time = z.int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const plain = (max: number) => z.string().max(max).refine((value) => !/[\p{Cs}\p{Cc}]/u.test(value.replace(/[\t\n\r]/g, '')));
const nonblank = (max: number) => plain(max).refine((value) => /[^\s\p{Cf}]/u.test(value));
const model = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_./:@+-]*(?:\[\d+m\])?$/);
const unique = <T>(items: readonly T[], key: (item: T) => string): boolean => new Set(items.map(key)).size === items.length;
const skill = z.strictObject({ name: z.string().max(64).regex(SHARED_SKILL_NAME), revision: digest });
const profile = z.strictObject({
  name: nonblank(100).refine((value) => !/[\r\n\t]/.test(value)), instructions: nonblank(16_000),
  skills: z.array(skill).max(32).refine((items) => unique(items, (item) => item.name)),
  harness: id.nullable(), model: model.nullable(), hostOverrideId: id.nullable()
});
const revision = profile.extend({ version, createdAt: time, archived: z.boolean() });
const preferences = z.strictObject({ version: time, text: nonblank(8_000).nullable(), updatedAt: time });
const storedProfile = z.strictObject({ id: uuid, ownerId: uuid, revisions: z.array(revision).min(1), preferences });
const target = z.strictObject({ botId: uuid, expectedVersion: version });
const grantSelection = z.strictObject({ projectId: id, access: z.enum(['read', 'write']) });
const draft = target.extend({ brief: plain(16_000), projectId: id.nullable(), grants: z.array(grantSelection).max(32).refine((items) => unique(items, (item) => item.projectId)), hostOverrideId: id.nullable() });
export const botRequest = {
  none: z.undefined(),
  preview: z.strictObject({ enabled: z.boolean() }),
  template: z.strictObject({ id: z.literal('review') }),
  profile,
  edit: target.extend({ profile }),
  archive: target,
  memoryEdit: target.extend({ expectedVersion: time, text: nonblank(8_000) }),
  forget: target.extend({ expectedVersion: time }),
  draft,
  start: z.strictObject({ draft, actionId: id }),
  chat: target.extend({ text: nonblank(16_000) }),
  session: z.strictObject({ sessionId: z.string().regex(/^managed_[A-Za-z0-9-]{36}$/) }),
  revokeGrant: z.strictObject({ sessionId: z.string().regex(/^managed_[A-Za-z0-9-]{36}$/), grantId: uuid, expectedVersion: version })
};

const binding = z.strictObject({ hostId: uuid, harness: id, model, billingRoute: z.enum(['unknown', 'subscription', 'api']), policyVersion: version, runner: z.enum(['scripted', 'qualified']) });
const run = z.strictObject({ id: uuid, botId: uuid, botVersion: version, ownerId: uuid, sessionId: id, binding });
const conversation = run.extend({ mode: z.literal('chat-safe') });
const grant = grantSelection.extend({ id: uuid, ownerId: uuid, jobId: uuid, issuedBy: uuid, workspaceRef: id, issuedAt: time, revokedAt: time.nullable() });
const jobBase = { brief: nonblank(16_000), grantsVersion: version, createdAt: time, updatedAt: time };
const job = z.union([
  run.extend({
    ...jobBase, projectId: id, grants: z.array(grant).max(32), workspaceRef: id.nullable(),
    state: z.enum(BOT_LIFECYCLE_STATES), checkRequired: z.boolean(), stopReason: z.enum(BOT_STOP_REASONS).optional()
  }),
  run.extend({
    ...jobBase, brief: plain(16_000), projectId: id.nullable(), binding: z.null(), grants: z.tuple([]),
    workspaceRef: z.null(), sessionId: z.null(), state: z.literal('blocked'), checkRequired: z.literal(false)
  })
]);
const receipt = z.strictObject({ ownerId: uuid, botId: uuid, actionId: id, requestDigest: digest, jobId: uuid, sessionId: id.nullable(), createdAt: time });
const audit = z.strictObject({
  sequence: version, ownerId: uuid, botId: uuid, jobId: uuid.nullable(), actor: z.literal('owner'),
  kind: z.enum(BOT_AUDIT_KINDS),
  at: time, policyVersion: version, reason: z.enum(BOT_AUDIT_REASONS).nullable()
});
const stateSchema = z.strictObject({
  schemaVersion: z.literal(BOT_SCHEMA_VERSION), previewEnabled: z.boolean(),
  owner: z.strictObject({ id: uuid, defaultHostId: uuid }), host: z.strictObject({ id: uuid, kind: z.literal('local') }),
  profiles: z.array(storedProfile), conversations: z.array(conversation), jobs: z.array(job), receipts: z.array(receipt), audit: z.array(audit).max(BOT_AUDIT_LIMIT)
});
export type BotState = z.infer<typeof stateSchema>;

function consistent(state: BotState): boolean {
  const { owner, host, profiles, jobs, receipts, conversations, audit: events } = state;
  if (owner.defaultHostId !== host.id || owner.id === host.id || !unique(profiles, (p) => p.id)) return false;
  const byBot = new Map(profiles.map((p) => [p.id, p]));
  for (const p of profiles) {
    if (p.ownerId !== owner.id || p.revisions.some((r, index) => r.version !== index + 1 || (r.archived && (index === 0 || index !== p.revisions.length - 1)))) return false;
    if (p.preferences.version === 0 && (p.preferences.text !== null || p.preferences.updatedAt !== 0)) return false;
  }
  const runs = [...jobs, ...conversations];
  if (!unique(runs, (r) => r.id) || !unique(runs.filter((r) => r.sessionId !== null), (r) => r.sessionId)) return false;
  if (runs.some((r) => r.ownerId !== owner.id || (r.binding && r.binding.hostId !== host.id) || !byBot.get(r.botId)?.revisions[r.botVersion - 1])) return false;
  const byJob = new Map(jobs.map((j) => [j.id, j]));
  if (jobs.some((j) => !unique(j.grants, (g) => g.id) || j.grants.some((g) => g.ownerId !== owner.id || g.issuedBy !== owner.id || g.jobId !== j.id))) return false;
  if (jobs.length !== receipts.length || !unique(receipts, (r) => r.jobId) || !unique(receipts, (r) => JSON.stringify([r.botId, r.actionId]))) return false;
  if (receipts.some((r) => {
    const j = byJob.get(r.jobId);
    return !j || r.ownerId !== owner.id || r.botId !== j.botId || r.sessionId !== j.sessionId;
  })) return false;
  return events.every((e, index) => {
    const previous = events[index - 1];
    return e.ownerId === owner.id && byBot.has(e.botId) && (e.jobId === null || byJob.get(e.jobId)?.botId === e.botId) &&
      (previous ? e.sequence === previous.sequence + 1 : events.length === BOT_AUDIT_LIMIT || e.sequence === 1);
  });
}

export function appendBotAudit(state: BotState, event: Omit<BotAuditEvent, 'ownerId' | 'actor' | 'sequence' | 'policyVersion'>): void {
  state.audit.push({ ...event, ownerId: state.owner.id, actor: 'owner', sequence: (state.audit.at(-1)?.sequence ?? 0) + 1, policyVersion: 1 });
  if (state.audit.length > BOT_AUDIT_LIMIT) state.audit.splice(0, state.audit.length - BOT_AUDIT_LIMIT);
}

/** JSON.parse handles grammar; walk the valid source before using its last-member-wins result. */
function parseAuthorityJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const members: Set<string>[] = [];
  // Consume entire strings, including escapes. Only a member name can precede a colon
  // in valid JSON. Array nesting doesn't affect which object owns a member.
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")(?=[\t\r\n ]*:)|"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    if (key !== undefined) {
      const name = JSON.parse(key) as string;
      const current = members.at(-1);
      if (!current || current.has(name)) throw new BotFault('store_unavailable');
      current.add(name);
    } else if (token === '{') members.push(new Set());
    else if (token === '}') members.pop();
  }
  return parsed;
}

/** One desktop owns userData. Re-read within the per-file queue; never reset an unreadable file. */
const queues = new Map<string, Promise<void>>();
export class BotStore {
  private readonly file: string;
  private observedFile = false;

  constructor(userData: string) {
    this.file = path.resolve(userData, BOT_STORE_FILENAME);
  }

  private ordered<T>(work: () => Promise<T>): Promise<T> {
    const run = (queues.get(this.file) ?? Promise.resolve()).then(work);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(this.file, tail);
    return run.finally(() => { if (queues.get(this.file) === tail) queues.delete(this.file); });
  }

  private async load(): Promise<BotState | null> {
    try {
      // Distinguish absence from a dangling link (also reported ENOENT by readFile).
      const stat = await fs.lstat(this.file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat && !this.observedFile) return null;
      this.observedFile = true;
      if (!stat?.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new BotFault('store_unavailable');
      const bytes = await fs.readFile(this.file);
      if (!isUtf8(bytes)) throw new BotFault('store_unavailable');
      const raw = parseAuthorityJson(bytes.toString('utf8'));
      if (typeof raw === 'object' && raw !== null && 'schemaVersion' in raw && Number.isSafeInteger(raw.schemaVersion) && raw.schemaVersion !== BOT_SCHEMA_VERSION) {
        throw new BotFault('unsupported_schema');
      }
      const parsed = stateSchema.safeParse(raw);
      if (!parsed.success || !consistent(parsed.data)) throw new BotFault('store_unavailable');
      return parsed.data;
    } catch (error) {
      if (error instanceof BotFault) throw error;
      throw new BotFault('store_unavailable');
    }
  }

  read(): Promise<BotState | null> {
    return this.ordered(() => this.load());
  }

  inspect<T>(read: (state: BotState | null) => T): Promise<T> {
    return this.ordered(async () => read(await this.load()));
  }

  setPreview<T>(enabled: boolean, change: (state: BotState) => T): Promise<T | undefined> {
    return this.ordered(async () => {
      const prior = await this.load();
      if ((prior?.previewEnabled ?? false) === enabled) return undefined;
      return this.update(prior, (state) => { state.previewEnabled = enabled; return change(state); });
    });
  }

  /** Only trusted main code may write. Reject before commit; no partially published memory state. */
  transact<T>(update: (state: BotState) => T | Promise<T>): Promise<T> {
    return this.ordered(async () => this.update(await this.load(), update));
  }

  /** Reconcile only an existing store with outstanding work under the same lock as reservations. */
  reconcile(needed: (state: BotState) => boolean, update: (state: BotState) => null): Promise<null> {
    return this.ordered(async () => {
      const state = await this.load();
      return state && needed(state) ? this.update(state, update) : null;
    });
  }

  /** Look up a durable result under the same lock that would reserve a new one. */
  transactOnce<T>(lookup: (state: Readonly<BotState>) => T | undefined, reserve: (state: BotState) => T | Promise<T>): Promise<T> {
    return this.ordered(async () => {
      const prior = await this.load();
      const existing = prior ? lookup(prior) : undefined;
      return existing === undefined ? this.update(prior, reserve) : existing;
    });
  }

  private async update<T>(prior: BotState | null, update: (state: BotState) => T | Promise<T>): Promise<T> {
    const hostId = prior?.host.id ?? randomUUID();
    const next: BotState = prior ?? {
      schemaVersion: BOT_SCHEMA_VERSION, previewEnabled: false, owner: { id: randomUUID(), defaultHostId: hostId },
      host: { id: hostId, kind: 'local' }, profiles: [], conversations: [], jobs: [], receipts: [], audit: []
    };
    const value = await update(next);
    const parsed = stateSchema.safeParse(next);
    if (!parsed.success || !consistent(parsed.data)) throw new BotFault('store_unavailable');
    try {
      await writeJson(this.file, parsed.data, { mode: 0o600 });
    } catch {
      throw new BotFault('write_failed');
    }
    this.observedFile = true;
    return value;
  }
}
