/**
 * What the app keeps of reviews: one file beside `bots.json`, which gets no field from them, because an older app
 * version drops the fields it doesn't know and leaves a file it doesn't know alone. Written only once a job is reviewed or a switch is set.
 *
 * Version 2 adds the merge queue. The number in the file stays 1: every version so far refuses a file with another one,
 * and keeps a field it doesn't know. So what is new goes into optional fields of its own beside the lists.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DIAGNOSES, FINDING_CLASSES, INVESTIGATION_STATUSES, QUESTION_KINDS, REVIEW_AXES, REVIEW_STATUSES, type ReviewState } from '../../shared/review';
import { BOT_HARNESSES } from '../../shared/bots';
import { OWN_REVIEW_STORE_FILENAME, REVIEW_STORE_FILENAME } from '../bots/private-files';
import type { Logger } from '../log';
import { errorMessage } from '../util/async';
import { exists, writeJson, writeText } from '../util/fs';

const time = z.number().int().nonnegative();
const id = z.string().min(1);
const effort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const model = z.object({ provider: z.string().min(1), model: z.string().min(1) });
const source = z.enum(['call', 'session', 'job', 'bot', 'app', 'harness', 'none']);
const v = z.literal(1);
const own = z.looseObject({
  sessionId: id, root: id, kind: z.enum(['change', 'commit', 'files']), plain: z.boolean(), title: z.string(), files: z.array(z.object({ path: z.string(), sha256: z.string().optional() })).optional(),
  leftOut: z.array(z.object({ path: z.string(), why: z.string() })), runs: z.string(), agreement: z.string(), hidden: z.boolean().optional()
});

// Loose, unlike `bots.json`: what a later version adds to a record survives a change made by this one.
const scope = z.looseObject({
  v, id, botId: id, jobId: id, jobTitle: z.string(), projectRoot: id, target: z.string(), builderSessionId: id, generation: z.number().int().positive(), repair: z.boolean(), sendsTo: z.string().optional(), route: z.string().optional(),
  briefs: z.array(z.object({ revision: z.number().int().positive(), text: z.string(), at: time, criteria: z.array(z.string()).optional() })).min(1), granted: z.number().int().nonnegative().optional(), auto: z.boolean().optional(), investigates: z.boolean().optional().catch(undefined), partial: z.boolean().optional(), refreshed: z.object({ head: id, base: id, at: time }).optional(), own: own.optional(), paused: z.object({ at: time }).optional(), createdAt: time, updatedAt: time
});
const candidate = z.looseObject({
  v, id, scopeId: id, head: id, target: z.object({ name: z.string(), sha: id }), shown: z.boolean().optional(), mergeBase: id, patchId: z.string(), brief: z.number().int().positive(), rulesDigest: z.string(), by: z.enum(['you', 'app']), at: time, afterStop: z.boolean().optional(),
  notRun: z.array(z.object({ axis: z.enum(REVIEW_AXES), why: z.string(), attemptId: z.string().optional() })).optional()
});
const settings = z.object({
  harness: z.enum(BOT_HARNESSES), asked: z.object({ model: model.optional(), effort: effort.optional() }), source: z.object({ harness: source, model: source, effort: source }),
  reported: z.object({ model: z.string().optional(), effort: effort.optional() }).optional()
});
const attempt = z.looseObject({
  v, id, scopeId: id, candidateId: id, axis: z.enum(REVIEW_AXES), round: z.number().int().positive(), why: z.enum(['first', 'recheck', 'replacement', 'criteria', 'base']), generation: z.number().int().positive(),
  sessionId: z.string().optional(),
  settings: settings.optional(),
  builderModel: z.string().optional(), independence: z.enum(['same', 'different', 'unknown']).optional(), manifest: z.string().optional(), status: z.enum(REVIEW_STATUSES), detail: z.string().optional(),
  report: z.string().optional(), inspected: z.array(z.string()).optional(), limitations: z.array(z.string()).optional(), corrected: z.boolean().optional(), limited: z.boolean().optional(), replaces: z.string().optional(),
  criteria: z.array(z.object({ id, result: z.enum(['pass', 'fail', 'unclear']), seen: z.string(), evidence: z.array(z.string()) })).optional(),
  createdAt: time, startedAt: time.optional(), endedAt: time.optional()
});
const finding = z.looseObject({
  v, id, attemptId: id, ref: z.string(), classification: z.enum(FINDING_CLASSES), fails: z.array(z.string()).optional(), impact: z.string(), location: z.string(), expected: z.string(), observed: z.string(), path: z.array(z.string()),
  test: z.object({ file: z.string(), name: z.string(), body: z.string(), failsWith: z.string() }).optional(), actionable: z.boolean(),
  proof: z.object({
    state: z.enum(['confirmed', 'not-failing', 'unseen']), detail: z.string(), run: z.object({ command: z.string(), exitCode: z.number().optional(), output: z.string() }).optional(),
    passed: z.object({ command: z.string(), output: z.string() }).optional(), changedTest: z.object({ described: z.string(), actual: z.string() }).optional()
  }).optional(),
  answer: z.object({ said: z.enum(['fixed', 'not-confirmed', 'disputed']), reason: z.string() }).optional()
});
const operation = z.looseObject({
  v, id, scopeId: id, attemptId: id, attemptIds: z.array(id).optional(), action: z.enum(['start-review', 'send-repair']), generation: z.number().int().positive(), head: id, state: z.enum(['intent', 'sent', 'done', 'held', 'failed']),
  detail: z.string().optional(), at: time, settledAt: time.optional()
});
const baseCheck = z.looseObject({
  v, id, scopeId: id, candidateId: id, head: id, from: z.object({ name: z.string(), sha: id }), to: id, brief: z.number().int().positive(), files: z.array(z.string()), redo: z.array(z.enum(REVIEW_AXES)), reason: z.string(),
  conflict: z.boolean().optional(), newer: z.boolean().optional(), at: time
});
// A value of a later version must not switch reviews off here: it only means less than what is known.
const investigation = z.looseObject({
  v, id, scopeId: id, candidateId: id, findingId: id, kind: z.enum(QUESTION_KINDS).catch('unclear'), question: z.string(), by: z.enum(['you', 'app']), generation: z.number().int().positive(), brief: z.number().int().positive(), sendsTo: z.string(), route: z.string(),
  status: z.enum(INVESTIGATION_STATUSES).catch('interrupted'), detail: z.string().optional(),
  diagnosis: z.object({
    result: z.enum(DIAGNOSES).catch('unresolved'), because: z.string(), basis: z.enum(['output', 'code']).optional(), path: z.array(z.string()), evidence: z.array(z.object({ place: z.string(), shows: z.string() })), notChecked: z.array(z.string())
  }).optional(),
  sessionId: z.string().optional(), settings: settings.optional(), builderModel: z.string().optional(), independence: z.enum(['same', 'different', 'unknown']).optional(), manifest: z.string().optional(), limitations: z.array(z.string()).optional(), report: z.string().optional(),
  corrected: z.boolean().optional(), limited: z.boolean().optional(), replaces: z.string().optional(), afterStop: z.boolean().optional(), createdAt: time, startedAt: time.optional(), endedAt: time.optional()
});
const stateSchema = z.looseObject({ version: v, scopes: z.array(scope), candidates: z.array(candidate), attempts: z.array(attempt), findings: z.array(finding), operations: z.array(operation), baseChecks: z.array(baseCheck).optional(), investigations: z.array(investigation).optional(), autoInvestigates: z.unknown().optional(), auto: z.unknown().optional(), handed: z.unknown().optional(),
  mergeQueue: z.unknown().optional(), mergeItems: z.unknown().optional(), mergeOperations: z.unknown().optional(), tuning: z.unknown().optional() });

const emptyState = (): ReviewState => ({ version: 1, scopes: [], candidates: [], attempts: [], findings: [], operations: [] });
/** What a change returns that has nothing to change. Nothing is written then. */
export const UNCHANGED = Symbol('unchanged');
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

export class ReviewStore {
  readonly file: string;
  private readonly artifacts: string;
  private state = emptyState();
  private loaded?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  /** Why reviews are off. The file is left as it is, and bots work on. */
  problem?: string;

  /** `own`: the reviews outside bots. They have a file and texts of their own, so neither kind can lose or change the other's. */
  constructor(userData: string, private readonly log: Logger = () => undefined, own = false) {
    this.file = path.join(userData, own ? OWN_REVIEW_STORE_FILENAME : REVIEW_STORE_FILENAME);
    this.artifacts = path.join(userData, own ? 'own-review-artifacts' : 'review-artifacts');
  }

  load(): Promise<void> { return this.loaded ??= this.read(); }

  private async read(): Promise<void> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
      const parsed = stateSchema.safeParse(raw);
      if (parsed.success) this.state = parsed.data;
      else this.problem = 'Saved reviews are in a format this version cannot read, so reviews are off. They have not been changed.';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.problem = 'Saved reviews could not be read, so reviews are off. They have not been changed.';
      this.log('warn', `reviews: ${this.file} could not be read: ${errorMessage(error)}`);
    }
  }

  /** The live state; callers must not mutate it. */
  get current(): Readonly<ReviewState> { return this.state; }

  async flush(): Promise<void> { await this.chain; }

  /** Serialized. A change is visible only once it is on disk. */
  update<T>(change: (draft: ReviewState) => T): Promise<T> {
    const run = this.chain.then(async () => {
      await this.load();
      if (this.problem) throw new Error(this.problem);
      const draft = structuredClone(this.state);
      const result = change(draft);
      if (result === UNCHANGED) return result;
      await writeJson(this.file, draft, { mode: 0o600 });
      this.state = draft;
      return result;
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Reports and other long texts are kept by their hash, outside the file. */
  async keep(text: string): Promise<string> {
    const name = digest(text);
    const file = path.join(this.artifacts, name);
    if (!await exists(file)) await writeText(file, text);
    return name;
  }

  /** Undefined if it is gone or no longer what was kept. */
  async kept(name: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{64}$/.test(name)) return undefined;
    const text = await fs.readFile(path.join(this.artifacts, name), 'utf8').catch((error: unknown) => {
      this.log('warn', `reviews: a kept report could not be read: ${errorMessage(error)}`);
      return undefined;
    });
    return text !== undefined && digest(text) === name ? text : undefined;
  }

  /** Forget everything about these jobs, and the texts nothing else points to. */
  async forget(scopes: readonly string[]): Promise<void> {
    if (!scopes.length) return;
    const gone = await this.update((draft) => {
      const of = ({ scopeId }: { scopeId: string }) => scopes.includes(scopeId);
      const attempts = new Set(draft.attempts.filter(of).map((entry) => entry.id));
      const reports = [...draft.attempts, ...draft.investigations ?? []].filter(of).flatMap(({ report }) => report ?? []);
      draft.scopes = draft.scopes.filter((entry) => !scopes.includes(entry.id));
      draft.candidates = draft.candidates.filter((entry) => !of(entry));
      draft.operations = draft.operations.filter((entry) => !of(entry));
      draft.attempts = draft.attempts.filter((entry) => !of(entry));
      if (draft.investigations) draft.investigations = draft.investigations.filter((entry) => !of(entry));
      if (draft.baseChecks) draft.baseChecks = draft.baseChecks.filter((entry) => !of(entry));
      draft.findings = draft.findings.filter((entry) => !attempts.has(entry.attemptId));
      return reports.filter((name) => ![...draft.attempts, ...draft.investigations ?? []].some(({ report }) => report === name));
    });
    await Promise.all(gone.map((name) => fs.rm(path.join(this.artifacts, name), { force: true })));
  }
}
