import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BOT_COLORS, BOT_CONTEXT_LIMITS, BOT_HARNESSES, BOT_HELD, BOT_JOB_STATUSES, BOT_LIMITS, BOT_PROACTIVITY, WORKING_JOBS, type Bot, type BotDecision, type BotJob, type BotRestorePoint, type BotSuggestion, type JobRecap } from '../../shared/bots';
import type { BotPause } from '../../shared/bot-limits';
import type { PermissionMode } from '../../shared/types';
import type { Logger } from '../log';
import { errorMessage } from '../util/async';
import { writeJson } from '../util/fs';
import { explainOld } from './cleanup';
import { closeDecisions } from './decisions';
import { holdOldState } from './last-good';
import { collectRecaps } from './recaps';
import { BOT_STORE_FILENAME } from './private-files';

/** Something a bot has not been told yet. */
export interface BotEvent {
  id: string;
  botId: string;
  jobId?: string;
  /** A newer event with the same key replaces an older one the bot has not read, so only news that is outdated by it may share one. */
  key: string;
  title: string;
  text: string;
  /** Told with the next update or message, but not a reason to wake the bot. */
  quiet?: boolean;
  turnStatus?: 'completed' | 'interrupted' | 'failed';
  /** The user or a routine asked for it, so it is told even to a bot whose updates are off. */
  owed?: boolean;
  /** The question the user answered with this. Such an event is the user's word, and goes out in a turn of its own. */
  answers?: string;
  /** It went out before, in a turn that did not end well, so the bot may have acted on it. */
  again?: boolean;
  /** The message it went out with, and the last turn that had ended by then. It is gone once the message's own turn ended well. */
  given?: { item: string; after?: string };
  at: number;
}

export interface BotState {
  version: 2;
  bots: Bot[];
  jobs: BotJob[];
  suggestions: BotSuggestion[];
  decisions: BotDecision[];
  restore: BotRestorePoint[];
  events: BotEvent[];
  recaps?: JobRecap[];
  /** Per bot: when it last checked in, and the facts it has already seen. */
  checkIns: Record<string, { at: number; seen: string[] }>;
  /** Routines that carry the user's own request, so their turns may start work. */
  schedules: string[];
  /** What the user typed to a bot, or to one of its jobs, until it has arrived there. */
  unread: { botId: string; jobId?: string; item: string; text: string }[];
  /** Accounts that are out of usage. */
  pauses: BotPause[];
  /** What the user still has to be told about this file itself. */
  notice?: string;
}

const text = (max: number) => z.string().max(max);
const time = z.number().int().nonnegative();
const effort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const model = z.object({ provider: z.string().min(1), model: z.string().min(1) });
const permissionMode = z.enum(['ask', 'accept-edits', 'plan', 'auto', 'full-auto'] as const satisfies readonly PermissionMode[]);

export const profileSchema = z.strictObject({
  name: text(BOT_LIMITS.name).trim().min(1).regex(/^[^\r\n]+$/),
  role: text(BOT_LIMITS.role),
  maxWorkingJobs: z.number().int().min(WORKING_JOBS.min).max(WORKING_JOBS.max).optional(),
  color: z.enum(BOT_COLORS),
  harness: z.enum(BOT_HARNESSES),
  jobHarness: z.enum(BOT_HARNESSES).optional(),
  model: model.optional(),
  effort: effort.optional(),
  contextLimit: z.enum(BOT_CONTEXT_LIMITS).optional(),
  jobContextLimit: z.enum(BOT_CONTEXT_LIMITS).optional(),
  projects: z.union([z.literal('all'), z.array(z.string().min(1)).min(1).max(100)]),
  permissionMode,
  merge: z.enum(['ask', 'auto']),
  afterMerge: z.literal('leave').optional(),
  proactivity: z.enum(BOT_PROACTIVITY),
  hours: z.strictObject({ from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24) }).refine(({ from, to }) => from < to)
});

const memory = z.object({ id: z.string(), text: text(BOT_LIMITS.memory), by: z.enum(['you', 'bot']), at: time });
const bot = profileSchema.extend({ id: z.string().min(1), createdAt: time, updatedAt: time, archived: z.boolean().optional(), held: z.boolean().optional(), restored: z.boolean().optional(), chatSessionId: z.string().nullable(), memory: z.array(memory) });
const place = z.object({ path: z.string(), branch: z.string() });
const job = z.object({
  id: z.string().min(1), botId: z.string().min(1), title: z.string(), brief: z.string(), projectRoot: z.string().min(1), effort: effort.optional(),
  jobHarness: profileSchema.shape.jobHarness,
  createdAt: time, updatedAt: time, after: z.string().optional(), from: z.string().optional(), sessionIds: z.array(z.string()), builderSessionId: z.string().optional(), briefs: z.record(z.string(), z.string()).optional(), ownBriefs: z.record(z.string(), z.string()).optional(),
  outbox: z.array(z.object({ text: z.string(), effort: effort.optional() })).optional(), plain: z.boolean().optional(),
  worktree: place.extend({ base: z.string().nullable() }).optional(), extras: z.array(place), moved: z.array(z.string()).optional(),
  pr: z.object({
    url: z.string(), number: z.number(), state: z.enum(['open', 'merged', 'closed']), head: z.string().optional(), base: z.string().optional(),
    checks: z.enum(['running', 'passed', 'failed', 'none', 'unknown']), merge: z.enum(['ready', 'blocked', 'unknown']), openedAt: time.optional(), headAt: time.optional(), incomplete: z.boolean().optional()
  }).optional(),
  mergeRequest: z.object({ head: z.string(), base: z.string(), summary: z.string(), at: time, asOf: z.string().optional(), cardId: z.string().optional(), reason: z.string().optional() }).optional(), mayMerge: z.boolean().optional(), ownWord: z.boolean().optional(),
  background: z.record(z.string(), z.array(z.object({ id: z.string(), label: z.string() }))).optional(), cutOff: z.record(z.string(), z.array(z.string())).optional(),
  paused: z.object({ at: time, sessions: z.array(z.string()), off: z.boolean().optional() }).optional(),
  halted: z.boolean().optional(), stopped: z.boolean().optional(), hold: z.object({ why: z.string(), at: time }).optional().catch(undefined), stalls: z.array(z.object({ key: z.string(), at: time })).optional(), attention: z.object({ kind: z.enum(['limit', 'start', 'merge', 'cleanup', 'closed']), text: z.string(), at: time }).optional(),
  autoTurns: z.number(), checkFailures: z.number(), sentBack: z.number(), seenTurns: z.record(z.string(), z.string()),
  reported: z.array(z.string()).optional(), seenReview: z.object({ comments: z.array(z.string()), decision: z.string().optional() }).optional(),
  ended: z.object({ outcome: z.enum(['landed', 'finished', 'dropped']), summary: z.string(), at: time }).optional(),
  // A reason that this version does not know reads as none, and the sentence saved with it still says what it was.
  cleanup: z.object({ state: z.enum(['pending', 'blocked', 'done']), why: z.enum(BOT_HELD).optional().catch(undefined), calm: z.boolean().optional(), reason: z.string().optional(), at: time }).optional(),
  sync: z.object({ branch: z.string(), state: z.enum(['todo', 'held', 'done', 'skipped', 'failed']), reason: z.string().optional(), restart: z.boolean().optional() }).optional().catch(undefined),
  keep: z.boolean().optional(), kept: z.boolean().optional(), discard: z.boolean().optional(), agreed: z.array(z.string()).optional(),
  mergedBy: z.enum(['you', 'bot']).optional()
});
const savedLimit = z.enum(BOT_CONTEXT_LIMITS).optional().catch(undefined);
const stateSchema = z.object({
  version: z.literal(2), bots: z.array(bot), jobs: z.array(job), contextLimits: z.record(z.string(), z.object({ chat: savedLimit, job: savedLimit })).optional(), leaveFolder: z.array(z.string()).optional(),
  suggestions: z.array(z.object({
    id: z.string(), botId: z.string(), title: z.string(), reason: z.string(), projectRoot: z.string(), brief: z.string(),
    state: z.enum(['open', 'started', 'later', 'never']), at: time
  })),
  decisions: z.array(z.object({
    id: z.string(), botId: z.string(), jobId: z.string().optional(), question: z.string(), why: z.string(),
    options: z.array(z.object({ label: z.string(), does: z.string(), starts: z.object({ projectRoot: z.string(), title: z.string() }).optional(), effort: effort.optional(), goesOn: z.boolean().optional() })),
    recommended: time, many: z.boolean().optional(), state: z.enum(['open', 'answered', 'dismissed', 'withdrawn', 'replaced', 'over']),
    answer: z.object({ chosen: z.array(time), words: z.string().optional() }).optional(), started: z.array(time).optional(), at: time
  })).default([]),
  restore: z.array(z.object({
    id: z.string(), jobId: z.string().optional(), root: z.string(), ref: z.string(), sha: z.string(), branch: z.string(), uncommitted: z.boolean(), landed: z.boolean().optional(), label: z.string(), at: time, expiresAt: time
  })),
  recaps: z.array(z.object({
    sessionId: z.string(), before: z.string().optional(),
    rows: z.array(z.object({ jobId: z.string(), title: z.string(), text: z.string(), url: z.string().optional(), source: z.string().optional(), state: z.enum(BOT_JOB_STATUSES).optional().catch(undefined) }))
  })).optional(),
  events: z.array(z.object({
    turnStatus: z.enum(['completed', 'interrupted', 'failed']).optional(),
    id: z.string(), botId: z.string(), jobId: z.string().optional(), key: z.string(), title: z.string(), text: z.string(), quiet: z.boolean().optional(), owed: z.boolean().optional(), answers: z.string().optional(), again: z.boolean().optional(), given: z.object({ item: z.string(), after: z.string().optional() }).optional(), at: time
  })),
  checkIns: z.record(z.string(), z.object({ at: time, seen: z.array(z.string()) })),
  schedules: z.array(z.string()),
  unread: z.array(z.object({ botId: z.string(), jobId: z.string().optional(), item: z.string(), text: z.string() })).default([]),
  pauses: z.array(z.object({
    account: z.string(), model: z.string().optional(), since: time, at: time, resetsAt: time.optional(), nextAt: time.optional(), tries: z.number().int().nonnegative(), credits: z.boolean().optional()
  })).default([]),
  notice: z.string().optional()
});
/** The last good copy: the same, and when that was saved. */
const copySchema = stateSchema.extend({ savedAt: time });

/** What is kept from a v0.4 preview profile: who the bot is and what it was told to remember. */
const previewSchema = z.object({
  schemaVersion: z.literal(1),
  profiles: z.array(z.object({
    revisions: z.array(z.object({ name: z.string(), instructions: z.string(), harness: z.string().nullable(), createdAt: time, archived: z.boolean() })).min(1),
    preferences: z.object({ text: z.string().nullable(), updatedAt: time })
  }))
});

export const emptyState = (): BotState => ({ version: 2, bots: [], jobs: [], suggestions: [], decisions: [], restore: [], events: [], checkIns: {}, schedules: [], unread: [], pauses: [] });

/** `desktop-dev-k3f9ab`: readable in a folder name or a log, and never reused. */
export function newBotId(name: string, taken: readonly Bot[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'bot';
  let id: string;
  do { id = `${slug}-${randomBytes(3).toString('hex')}`; } while (taken.some((entry) => entry.id === id));
  return id;
}

function fromPreview(raw: unknown): BotState | undefined {
  const parsed = previewSchema.safeParse(raw);
  if (!parsed.success) return;
  const state = emptyState();
  for (const { revisions, preferences } of parsed.data.profiles) {
    const [first] = revisions;
    const last = revisions.at(-1);
    if (!first || !last) continue;
    const at = last.createdAt;
    const name = last.name.replace(/\s+/g, ' ').trim().slice(0, BOT_LIMITS.name) || 'Bot';
    const lines = (preferences.text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    state.bots.push({
      id: newBotId(name, state.bots), name, role: last.instructions.slice(0, BOT_LIMITS.role), color: BOT_COLORS[state.bots.length % BOT_COLORS.length] ?? 'blue',
      harness: BOT_HARNESSES.find((id) => id === last.harness) ?? 'claude', projects: 'all', permissionMode: 'auto', merge: 'ask', proactivity: 'suggest',
      hours: { from: 8, to: 20 }, createdAt: first.createdAt, updatedAt: at, ...(last.archived ? { archived: true } : {}), chatSessionId: null,
      memory: lines.slice(0, BOT_LIMITS.memories).map((line, index) => ({ id: `mem_${index}`, text: line.slice(0, BOT_LIMITS.memory), by: 'you', at: preferences.updatedAt }))
    });
  }
  return state;
}

/** Earlier versions refuse a whole file over one unknown field in a bot, and skip one beside the bots. So its context limits go there, and whether it leaves the user's folder alone. */
function toFile({ bots, ...state }: BotState) {
  const contextLimits = Object.fromEntries(bots.flatMap(({ id, contextLimit: chat, jobContextLimit: job }) => chat || job ? [[id, { ...(chat ? { chat } : {}), ...(job ? { job } : {}) }]] : []));
  const leaveFolder = bots.flatMap(({ id, afterMerge }) => afterMerge ? [id] : []);
  return { ...state, bots: bots.map(({ contextLimit: _chat, jobContextLimit: _job, afterMerge: _after, ...bot }) => bot), ...(Object.keys(contextLimits).length ? { contextLimits } : {}), ...(leaveFolder.length ? { leaveFolder } : {}) };
}

/** Reads what any version so far saved. */
function readState(raw: unknown): BotState | undefined {
  const current = stateSchema.safeParse(raw);
  const { contextLimits = {}, leaveFolder = [], ...saved } = current.success ? current.data : {};
  const state = current.success ? saved as BotState : fromPreview(raw);
  for (const entry of state?.bots ?? []) {
    const { chat, job } = contextLimits[entry.id] ?? {};
    if (chat) entry.contextLimit = chat;
    if (job) entry.jobContextLimit = job;
    if (leaveFolder.includes(entry.id)) entry.afterMerge = 'leave';
  }
  for (const entry of state?.jobs ?? []) {
    // Earlier versions forgot a stop once it was on file. Nobody is to be told that such a job stands still.
    if (entry.halted) entry.stopped ??= true;
    explainOld(entry);
    // Versions before this field, or an older one that ran since, leave it out. The first session is the builder there, whether or not it still exists.
    if (entry.sessionIds[0]) entry.builderSessionId ??= entry.sessionIds[0];
  }
  return state;
}

/** How far the copy may be behind while the app runs. Saves can come every second, and each copy is a second write to disk. */
export const COPY_EVERY_MS = 5 * 60_000;
const UNREAD = 'Your saved bots could not be read. They have not been changed.';
/** Long enough for whatever made a read come back short. */
const READ_AGAIN_MS = 200;

/**
 * One file under userData, and a last good copy beside it. Only a file that is no JSON at all is replaced, by that
 * copy, and it is kept under another name. For any other that cannot be read every change is refused instead.
 */
export class BotStore {
  readonly file: string;
  /** Ends in .tmp because that is what keeps it, and a damaged file, out of Git: see private-files.ts. */
  private readonly copy: string;
  private state = emptyState();
  /** When `state` was saved. Undefined: it is on no disk yet. */
  private savedAt?: number;
  /** The state the copy holds, as far as this run knows. */
  private copied?: BotState;
  private copyTimer?: NodeJS.Timeout;
  private closed = false;
  private loaded?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  problem?: string;

  constructor(userData: string, private readonly log: Logger = () => undefined) {
    this.file = path.join(userData, BOT_STORE_FILENAME);
    this.copy = `${this.file}.last-good.tmp`;
  }

  load(): Promise<void> {
    return this.loaded ??= this.read();
  }

  private async read(): Promise<void> {
    try {
      const { raw, savedAt } = await this.parsed();
      const state = readState(raw);
      if (state) this.saved(state, savedAt);
      else this.problem = 'Your saved bots are in a format this version cannot read. They have not been changed.';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.log('warn', `bots: ${this.file} could not be read: ${errorMessage(error)}`);
      // Anything else, such as a lock, says nothing about what is in it.
      if (!(error instanceof SyntaxError) || !await this.recover()) this.problem = UNREAD;
    }
  }

  /** Throws a SyntaxError if it is empty or no JSON, and still is a moment later. */
  private async parsed(): Promise<{ raw: unknown; savedAt: number }> {
    const look = async () => {
      const text = await fs.readFile(this.file, 'utf8');
      return { raw: JSON.parse(text) as unknown, savedAt: Math.floor((await fs.stat(this.file)).mtimeMs) };
    };
    try { return await look(); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
      return look();
    }
  }

  /** Puts the last good copy in place of a damaged file, which stays beside it. Says whether it could; if not, both files are as they were. */
  private async recover(): Promise<boolean> {
    const now = Date.now();
    const aside = `${this.file}.damaged-${now}.tmp`;
    let kept = false;
    try {
      const { savedAt, ...old } = copySchema.parse(JSON.parse(await fs.readFile(this.copy, 'utf8')));
      const state = holdOldState(readState(old) ?? old, savedAt, now);
      await fs.copyFile(this.file, aside, constants.COPYFILE_EXCL);
      kept = true;
      const handle = await fs.open(aside, 'r+');
      try {
        await handle.chmod(0o600);
        await handle.sync();
      } finally { await handle.close(); }
      await writeJson(this.file, toFile(state), { mode: 0o600 });
      this.saved(state, now);
      this.log('warn', `bots: ${this.file} was damaged and is kept as ${aside}. Loaded the copy from ${new Date(savedAt).toISOString()}`);
      return true;
    } catch (error) {
      this.log('warn', `bots: ${this.copy} could not be used instead: ${errorMessage(error)}`);
      if (kept) await fs.rm(aside, { force: true }).catch((left: unknown) => this.log('warn', `bots: ${aside} is left over: ${errorMessage(left)}`));
      return false;
    }
  }

  /** This is on disk, so it is good enough for the copy. */
  private saved(state: BotState, at: number): void {
    this.state = state;
    this.savedAt = at;
    if (this.closed || this.copyTimer) return;
    this.copyTimer = setTimeout(() => void this.refreshCopy(), COPY_EVERY_MS);
    this.copyTimer.unref?.();
  }

  /** No save waits for this, and one that fails is made up for by the next. */
  private async refreshCopy(): Promise<void> {
    clearTimeout(this.copyTimer);
    delete this.copyTimer;
    const { state, savedAt } = this;
    if (savedAt === undefined || state === this.copied) return;
    try {
      await writeJson(this.copy, { ...toFile(state), savedAt }, { mode: 0o600 });
      this.copied = state;
    } catch (error) {
      this.log('warn', `bots: ${this.copy} could not be written: ${errorMessage(error)}`);
    }
  }

  /** The live state; callers must not mutate it. */
  get current(): Readonly<BotState> {
    return this.state;
  }

  /** Resolves once everything asked for so far is on disk, or could not be put there. */
  async flush(): Promise<void> { await this.chain; }

  /** The same, for the last time: the copy is brought up to date as well. */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
    await this.refreshCopy();
  }

  /** Serialized. A change is visible only once it is on disk. */
  update<T>(change: (draft: BotState) => T): Promise<T> {
    const run = this.chain.then(async () => {
      await this.load();
      if (this.problem) throw new Error(this.problem);
      const draft = structuredClone(this.state);
      const result = change(draft);
      closeDecisions(draft);
      collectRecaps(this.state, draft);
      await writeJson(this.file, toFile(draft), { mode: 0o600 });
      this.saved(draft, Date.now());
      return result;
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}
