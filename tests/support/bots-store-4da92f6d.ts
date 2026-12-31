/**
 * The version-2 schema of `bots.json` exactly as commit 4da92f6d had it, before builders and reviews were saved.
 * Frozen: it stands for an older app that opens a newer profile. Never update it.
 */
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { writeJson } from '../../src/main/util/fs';

const BOT_COLORS = ['blue', 'violet', 'green', 'amber', 'rose', 'teal'] as const;
const BOT_HARNESSES = ['claude', 'pi', 'antigravity'] as const;
const BOT_HELD = ['commits', 'files', 'unfinished', 'shared', 'branch', 'open', 'stuck', 'locked', 'nested', 'submodules', 'large', 'repo', 'git', 'changed', 'other'] as const;
const BOT_LIMITS = { name: 60, role: 16_000, memory: 1_000, memories: 100, title: 120, brief: 16_000 } as const;
const BOT_PROACTIVITY = ['off', 'jobs', 'suggest'] as const;
const WORKING_JOBS = { min: 1, default: 3, max: 20 } as const;

const text = (max: number) => z.string().max(max);
const time = z.number().int().nonnegative();
const effort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const model = z.object({ provider: z.string().min(1), model: z.string().min(1) });
const permissionMode = z.enum(['ask', 'accept-edits', 'plan', 'auto', 'full-auto']);

const profileSchema = z.strictObject({
  name: text(BOT_LIMITS.name).trim().min(1).regex(/^[^\r\n]+$/),
  role: text(BOT_LIMITS.role),
  maxWorkingJobs: z.number().int().min(WORKING_JOBS.min).max(WORKING_JOBS.max).optional(),
  color: z.enum(BOT_COLORS),
  harness: z.enum(BOT_HARNESSES),
  jobHarness: z.enum(BOT_HARNESSES).optional(),
  model: model.optional(),
  effort: effort.optional(),
  projects: z.union([z.literal('all'), z.array(z.string().min(1)).min(1).max(100)]),
  permissionMode,
  merge: z.enum(['ask', 'auto']),
  proactivity: z.enum(BOT_PROACTIVITY),
  hours: z.strictObject({ from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24) }).refine(({ from, to }) => from < to)
});

const memory = z.object({ id: z.string(), text: text(BOT_LIMITS.memory), by: z.enum(['you', 'bot']), at: time });
const bot = profileSchema.extend({ id: z.string().min(1), createdAt: time, updatedAt: time, archived: z.boolean().optional(), held: z.boolean().optional(), chatSessionId: z.string().nullable(), memory: z.array(memory) });
const place = z.object({ path: z.string(), branch: z.string() });
const job = z.object({
  id: z.string().min(1), botId: z.string().min(1), title: z.string(), brief: z.string(), projectRoot: z.string().min(1), effort: effort.optional(),
  jobHarness: profileSchema.shape.jobHarness,
  createdAt: time, updatedAt: time, after: z.string().optional(), from: z.string().optional(), sessionIds: z.array(z.string()), briefs: z.record(z.string(), z.string()).optional(),
  outbox: z.array(z.object({ text: z.string(), effort: effort.optional() })).optional(), plain: z.boolean().optional(),
  worktree: place.extend({ base: z.string().nullable() }).optional(), extras: z.array(place), moved: z.array(z.string()).optional(),
  pr: z.object({
    url: z.string(), number: z.number(), state: z.enum(['open', 'merged', 'closed']), head: z.string().optional(), base: z.string().optional(),
    checks: z.enum(['running', 'passed', 'failed', 'none', 'unknown']), merge: z.enum(['ready', 'blocked', 'unknown']), openedAt: time.optional(), headAt: time.optional(), incomplete: z.boolean().optional()
  }).optional(),
  mergeRequest: z.object({ head: z.string(), base: z.string(), summary: z.string(), at: time, asOf: z.string().optional(), cardId: z.string().optional() }).optional(), mayMerge: z.boolean().optional(),
  background: z.record(z.string(), z.array(z.object({ id: z.string(), label: z.string() }))).optional(), cutOff: z.record(z.string(), z.array(z.string())).optional(),
  paused: z.object({ at: time, sessions: z.array(z.string()), off: z.boolean().optional() }).optional(),
  halted: z.boolean().optional(), stopped: z.boolean().optional(), stalls: z.array(z.object({ key: z.string(), at: time })).optional(), attention: z.object({ kind: z.enum(['limit', 'start', 'merge', 'cleanup', 'closed']), text: z.string(), at: time }).optional(),
  autoTurns: z.number(), checkFailures: z.number(), sentBack: z.number(), seenTurns: z.record(z.string(), z.string()),
  reported: z.array(z.string()).optional(), seenReview: z.object({ comments: z.array(z.string()), decision: z.string().optional() }).optional(),
  ended: z.object({ outcome: z.enum(['landed', 'finished', 'dropped']), summary: z.string(), at: time }).optional(),
  // A reason that this version does not know reads as none, and the sentence saved with it still says what it was.
  cleanup: z.object({ state: z.enum(['pending', 'blocked', 'done']), why: z.enum(BOT_HELD).optional().catch(undefined), calm: z.boolean().optional(), reason: z.string().optional(), at: time }).optional(),
  keep: z.boolean().optional(), kept: z.boolean().optional(), discard: z.boolean().optional(), agreed: z.array(z.string()).optional(),
  mergedBy: z.enum(['you', 'bot']).optional()
});
const stateSchema = z.object({
  version: z.literal(2), bots: z.array(bot), jobs: z.array(job),
  suggestions: z.array(z.object({
    id: z.string(), botId: z.string(), title: z.string(), reason: z.string(), projectRoot: z.string(), brief: z.string(),
    state: z.enum(['open', 'started', 'later', 'never']), at: time
  })),
  restore: z.array(z.object({
    id: z.string(), jobId: z.string().optional(), root: z.string(), ref: z.string(), sha: z.string(), branch: z.string(), uncommitted: z.boolean(), landed: z.boolean().optional(), label: z.string(), at: time, expiresAt: time
  })),
  recaps: z.array(z.object({
    sessionId: z.string(), before: z.string().optional(),
    rows: z.array(z.object({ jobId: z.string(), title: z.string(), text: z.string(), url: z.string().optional(), source: z.string().optional() }))
  })).optional(),
  events: z.array(z.object({
    turnStatus: z.enum(['completed', 'interrupted', 'failed']).optional(),
    id: z.string(), botId: z.string(), jobId: z.string().optional(), key: z.string(), title: z.string(), text: z.string(), quiet: z.boolean().optional(), owed: z.boolean().optional(), given: z.object({ item: z.string(), after: z.string().optional() }).optional(), at: time
  })),
  checkIns: z.record(z.string(), z.object({ at: time, seen: z.array(z.string()) })),
  schedules: z.array(z.string()),
  unread: z.array(z.object({ botId: z.string(), jobId: z.string().optional(), item: z.string(), text: z.string() })).default([]),
  pauses: z.array(z.object({
    account: z.string(), model: z.string().optional(), since: time, at: time, resetsAt: time.optional(), nextAt: time.optional(), tries: z.number().int().nonnegative(), credits: z.boolean().optional()
  })).default([])
});

type OldState = z.infer<typeof stateSchema>;

/** What that version did at any change: read, drop what it doesn't know, write everything back. */
export async function changeWithOldApp(file: string, change: (state: OldState) => void): Promise<void> {
  const state = stateSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
  change(state);
  await writeJson(file, state, { mode: 0o600 });
}
