/**
 * The reviews' file as the app from before S14 (4033ad1d) reads and writes it. Frozen: it stands for an older app that
 * opens a newer profile. Never update it.
 */
import { promises as fs } from 'node:fs';
import { z } from 'zod';

const REVIEW_AXES = ['standards', 'spec'] as const;
const REVIEW_STATUSES = ['queued', 'running', 'passed', 'changes', 'inconclusive', 'interrupted', 'stopped', 'stale'] as const;
const FINDING_CLASSES = ['defect', 'criterion', 'suspicion', 'taste', 'missing-proof', 'policy'] as const;
const QUESTION_KINDS = ['disputed', 'unclear', 'suspicion'] as const;
const DIAGNOSES = ['reproduced', 'infrastructure', 'existing', 'interaction', 'unresolved'] as const;
const INVESTIGATION_STATUSES = ['queued', 'running', 'answered', 'interrupted', 'stopped', 'stale'] as const;
const BOT_HARNESSES = ['claude', 'pi', 'antigravity'] as const;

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
const stateSchema = z.looseObject({ version: v, scopes: z.array(scope), candidates: z.array(candidate), attempts: z.array(attempt), findings: z.array(finding), operations: z.array(operation), baseChecks: z.array(baseCheck).optional(), investigations: z.array(investigation).optional(), autoInvestigates: z.unknown().optional(), auto: z.unknown().optional(), handed: z.unknown().optional() });


type OldState = z.output<typeof stateSchema>;
/** Throws where that version would switch reviews off. What it writes back is what it had understood, with a change of its own. */
export async function openWithAppBeforeS14(file: string, change: (state: OldState) => void): Promise<void> {
  const state = stateSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
  change(state);
  await fs.writeFile(file, JSON.stringify(state, null, 2));
}
