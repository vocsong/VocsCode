/**
 * The repository's check policy (docs/ASSIGNMENTS.md): `.github/vocs-code-policy.json`, read as it
 * was committed on the commit a mission started from, never from the candidate or the worktree. A
 * mission keeps that version for its whole life, so the work under check cannot weaken its own
 * checks; changing them takes a reviewed change on the base branch and a new mission.
 *
 * {
 *   "version": 1,
 *   "checks": [{ "id": "typecheck", "run": "npm run typecheck", "required": true, "timeoutMinutes": 20 }],
 *   "env": ["NODE_OPTIONS"]
 * }
 *
 * No Electron imports.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readFileAtCommit } from '../mission-mode/git-ops';

export const POLICY_PATH = '.github/vocs-code-policy.json';
const MAX_POLICY_BYTES = 64 * 1024;

const policySchema = z.strictObject({
  version: z.literal(1),
  checks: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'lowercase letters, digits and dashes'),
        run: z.string().min(1).max(2_000).regex(/\S/).refine((s) => !/[\r\n\0]/.test(s), 'one line'),
        required: z.boolean().default(true),
        timeoutMinutes: z.number().int().min(1).max(120).default(30)
      })
    )
    .min(1)
    .max(20)
    .refine((checks) => new Set(checks.map((c) => c.id)).size === checks.length, 'check ids must be unique'),
  /** Extra environment variables the checks may see, by exact name. */
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(50).default([])
});

export type CheckPolicy = z.infer<typeof policySchema>;
export type PolicyCheck = CheckPolicy['checks'][number];

export type PolicyRead =
  | { kind: 'none' }
  | { kind: 'ok'; policy: CheckPolicy; digest: string }
  | { kind: 'invalid'; error: string };

export function parseCheckPolicy(text: string): PolicyRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: 'invalid', error: `${POLICY_PATH} is not valid JSON` };
  }
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) {
    const where = [...new Set(parsed.error.issues.map((i) => `${i.path.join('.') || 'policy'}: ${i.message}`))].slice(0, 5);
    return { kind: 'invalid', error: `${POLICY_PATH} does not match version 1 (${where.join('; ')})` };
  }
  return { kind: 'ok', policy: parsed.data, digest: createHash('sha256').update(text, 'utf8').digest('hex') };
}

/** The policy as committed at `commit` in the repository `cwd` belongs to. */
export async function readCheckPolicy(cwd: string, commit: string): Promise<PolicyRead> {
  const file = await readFileAtCommit(cwd, commit, POLICY_PATH, MAX_POLICY_BYTES);
  if (!file.ok) return { kind: 'invalid', error: file.error };
  if ('missing' in file) return { kind: 'none' };
  return parseCheckPolicy(file.text);
}
