/** Formats the reader accepts. Anything else is malformed: an open item, never a pass. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CheckRun, Decision } from '../../shared/verification';

export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** The engine's canonical JSON, so that its own digests can be compared. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const time = z.iso.datetime({ offset: true });
const text = z.string().min(1);

const checkDefinition = z.looseObject({
  id: text,
  kinds: z.array(z.string()),
  source: z.enum(['run', 'attested']),
  report: z.string().optional(),
  attestedBy: z.array(z.string()).optional(),
  waivable: z.boolean().optional()
});
export type CheckDefinition = z.infer<typeof checkDefinition>;

const rule = z.looseObject({ id: text, require: z.array(z.string()), approvals: z.array(z.string()).optional() });

export const policySchema = z.looseObject({
  version: z.literal(2),
  checks: z.array(checkDefinition).min(1),
  rules: z.array(rule),
  fallback: rule
});
export type Policy = z.infer<typeof policySchema>;

const binding = z.looseObject({ base: commit, candidate: commit, patchId: text, policySha256: digest, taskSha256: digest });
const policySource = z.looseObject({ mode: z.string(), path: z.string(), blob: commit.optional() });
const reason = z.looseObject({ code: text, detail: z.string().optional(), check: z.string().optional() });
const pins = { schemaVersion: z.literal(2), vstack: z.string().optional(), profile: z.string(), binding, policySource, level: z.string().nullish() };

export const planSchema = z.looseObject({
  ...pins,
  checks: z.array(checkDefinition.extend({ requiresAttestation: z.boolean().optional() })).min(1),
  rules: z.array(rule),
  approvals: z.array(z.string()),
  reviews: z.array(z.looseObject({ role: text, agentAllowed: z.boolean() })),
  violations: z.array(reason),
  errors: z.array(reason),
  reasons: z.array(reason)
});
export type Plan = z.infer<typeof planSchema>;

const counts = z.looseObject({ tests: count, pass: count, fail: count, skipped: count, cancelled: count, todo: count });
const engineCheck = z.looseObject({
  id: text,
  source: z.string(),
  status: z.enum(['PASS', 'FAIL', 'ERROR', 'BLOCKED', 'STALE', 'WAIVED', 'NOT_RUN']),
  exitCode: z.number().nullish(),
  reason: z.string().nullish(),
  signal: z.string().nullish(),
  durationMs: z.number().nonnegative().optional(),
  counts: counts.optional(),
  log: z.looseObject({ sha256: digest.optional() }).optional(),
  definitionSha256: digest.nullish(),
  inputsSha256: digest.nullish(),
  /** The commit of the run that the engine took over, with the source `carried`. */
  carriedFrom: z.string().optional()
});
export type EngineCheck = z.infer<typeof engineCheck>;

export const reportSchema = z.looseObject({
  ...pins,
  runtime: z.looseObject({ platform: text, arch: z.string().optional(), node: z.string().optional() }),
  startedAt: time,
  finishedAt: time,
  outcome: z.enum(['PASS', 'PASS_WITH_EXCEPTIONS', 'FAIL', 'BLOCKED', 'STALE', 'POLICY_VIOLATION', 'ERROR']),
  checks: z.array(engineCheck),
  reasons: z.array(reason)
});
export type Report = z.infer<typeof reportSchema>;

/** What the base's `develop.mjs` printed, with what it was given and which copy of it ran. */
export const checklistSchema = z.looseObject({
  schemaVersion: z.literal(1),
  helperBlob: commit,
  planSha256: digest,
  reportSha256: digest,
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  output: z.looseObject({
    baseRefName: text,
    headRefName: text,
    baseRefOid: commit,
    headRefOid: commit,
    blocked: z.array(z.string()),
    evidence: z.array(z.string()),
    advisory: z.array(z.string())
  })
}).refine(({ exitCode, output }) => exitCode === (output.blocked.length ? 1 : output.evidence.length ? 2 : 0));
export type Checklist = z.infer<typeof checklistSchema>;

const subject = { repository: text, pullRequest: z.number().int().positive() };

export const checkRunSchema: z.ZodType<CheckRun> = z.object({
  schemaVersion: z.literal(1),
  id: text,
  check: text,
  binding: z.object({
    ...subject, base: commit.nullable(), head: commit, patchId: z.string().nullable(),
    policySha256: digest.nullable(), taskSha256: digest.nullable()
  }),
  runner: z.object({ role: z.enum(['engine', 'ci', 'runner', 'reviewer', 'approver', 'verifier']), name: text }),
  environment: z.object({ platform: z.string().nullable(), arch: z.string().nullable(), node: z.string().nullable() }),
  tests: z.object({ expected: count.nullable(), run: count.nullable(), skipped: count.nullable(), failed: count.nullable() }),
  result: z.enum(['passed', 'failed', 'error', 'blocked', 'stale', 'waived', 'pending', 'skipped', 'not-run', 'unknown']),
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  artifacts: z.array(z.object({ name: text, sha256: digest.optional(), url: z.string().optional() })),
  cost: z.object({ durationMs: z.number().nonnegative().nullable(), usd: z.number().nonnegative().nullable() })
});

export const decisionSchema: z.ZodType<Decision> = z.object({
  schemaVersion: z.literal(1),
  id: text,
  kind: z.enum(['review', 'waiver', 'approval', 'merge']),
  subject: z.object({ ...subject, head: commit, check: z.string().optional(), hold: z.string().optional() }),
  policySha256: digest.nullable(),
  who: z.object({ name: text, kind: z.enum(['person', 'agent']), role: z.enum(['owner', 'approver', 'reviewer', 'other']) }),
  source: z.object({ kind: z.enum(['app', 'github-comment', 'github-review']), url: z.string().optional() }),
  outcome: z.enum(['given', 'refused', 'inconclusive']),
  independence: z.object({
    fresh: z.boolean().nullable(), readOnly: z.boolean().nullable(), family: z.enum(['same', 'different', 'unknown'])
  }).optional(),
  reason: z.string().nullable(),
  risk: z.string().nullable(),
  limits: z.array(z.string()),
  at: time,
  ended: z.object({ at: time, why: text }).optional()
});

/**
 * The skipped tests of one offline suite beside those of the target branch. The engine records only
 * their number, so somebody has to supply the names.
 */
export const skipComparisonSchema = z.object({
  schemaVersion: z.literal(1),
  check: text,
  ...subject,
  base: commit,
  head: commit,
  /** Digest of the report whose count this explains. */
  reportSha256: digest,
  platform: text,
  /** `explanation` is what the pull request says about it. */
  skipped: z.array(z.object({ file: text, name: text, condition: text, explanation: z.string().optional() })),
  baseline: z.object({ platform: text, skipped: z.array(z.object({ file: text, name: text, condition: text })) })
});
export type SkipComparison = z.infer<typeof skipComparisonSchema>;
