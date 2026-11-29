/**
 * Issue→PR's view of GitHub CI (docs/ASSIGNMENTS.md): what the PR's checks say about the commit the
 * mission pushed, and marking the draft ready. GitHub stays the source of truth; nothing here merges.
 * Expected failures come back as `{ ok: false }`, never as a throw. No Electron imports.
 */
import { gh } from '../git';
import { which } from '../runtime';

export type CheckBucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';

export interface PrCheck {
  name: string;
  bucket: CheckBucket;
  required: boolean;
  link?: string;
}

export type PrCiStatus =
  | { ok: true; head: string; draft: boolean; state: 'OPEN' | 'CLOSED' | 'MERGED'; checks: PrCheck[]; mergeSha?: string }
  | { ok: false; error: string };

/** How a mission reaches GitHub; tests replace it. */
export interface CiPort {
  read(cwd: string, url: string): Promise<PrCiStatus>;
  markReady(cwd: string, url: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const BUCKETS: ReadonlySet<string> = new Set<CheckBucket>(['pass', 'fail', 'pending', 'skipping', 'cancel']);
const NO_CHECKS = /no (?:required )?checks reported/i;
const firstLine = (s: string) => s.trim().split('\n')[0]?.slice(0, 300) || 'unknown error';

/** One PR's head, draft state and checks, with which checks the base branch requires. */
export async function readPrCi(cwd: string, url: string): Promise<PrCiStatus> {
  if (!PR_URL.test(url)) return { ok: false, error: 'Invalid PR link.' };
  if (!which('gh')) return { ok: false, error: 'gh is not installed.' };
  const view = await gh(cwd, ['pr', 'view', url, '--json', 'headRefOid,isDraft,state,mergeCommit'], 20_000);
  if (view.code !== 0 || view.timedOut || view.truncated) return { ok: false, error: `gh pr view failed: ${firstLine(view.stderr || view.stdout)}` };
  let head = '';
  let draft = false;
  let state: 'OPEN' | 'CLOSED' | 'MERGED';
  let mergeSha: string | undefined;
  try {
    const v = JSON.parse(view.stdout) as { headRefOid?: unknown; isDraft?: unknown; state?: unknown; mergeCommit?: { oid?: unknown } | null };
    if (typeof v.headRefOid !== 'string' || !/^[0-9a-f]{40,64}$/i.test(v.headRefOid)) throw new Error('head');
    if (v.state !== 'OPEN' && v.state !== 'CLOSED' && v.state !== 'MERGED') throw new Error('state');
    head = v.headRefOid;
    draft = v.isDraft === true;
    state = v.state;
    if (v.mergeCommit && typeof v.mergeCommit.oid === 'string' && /^[0-9a-f]{40,64}$/i.test(v.mergeCommit.oid)) mergeSha = v.mergeCommit.oid;
  } catch {
    return { ok: false, error: 'gh returned an unreadable PR.' };
  }
  const all = await listChecks(cwd, url, false);
  if (!all.ok) return all;
  const required = await listChecks(cwd, url, true);
  if (!required.ok) return required;
  const requiredNames = new Set(required.checks.map((c) => c.name));
  const checks = all.checks.map((c) => ({ ...c, required: requiredNames.has(c.name) }));
  return { ok: true, head, draft, state, checks, ...(mergeSha ? { mergeSha } : {}) };
}

/** `gh pr checks` exits 1 on failures and 8 while pending; its JSON is what counts. */
async function listChecks(cwd: string, url: string, required: boolean): Promise<{ ok: true; checks: Omit<PrCheck, 'required'>[] } | { ok: false; error: string }> {
  const r = await gh(cwd, ['pr', 'checks', url, ...(required ? ['--required'] : []), '--json', 'name,bucket,link'], 20_000);
  if (r.timedOut || r.truncated) return { ok: false, error: 'gh pr checks did not answer in time.' };
  if (NO_CHECKS.test(`${r.stderr}\n${r.stdout}`)) return { ok: true, checks: [] };
  try {
    const parsed = JSON.parse(r.stdout) as unknown;
    if (!Array.isArray(parsed)) throw new Error('not a list');
    const checks = parsed.flatMap((c: { name?: unknown; bucket?: unknown; link?: unknown }) =>
      typeof c?.name === 'string' && typeof c.bucket === 'string' && BUCKETS.has(c.bucket)
        ? [{ name: c.name, bucket: c.bucket as CheckBucket, ...(typeof c.link === 'string' && c.link ? { link: c.link } : {}) }]
        : []);
    return { ok: true, checks };
  } catch {
    return { ok: false, error: `gh pr checks failed: ${firstLine(r.stderr || r.stdout)}` };
  }
}

export async function markPrReady(cwd: string, url: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!PR_URL.test(url)) return { ok: false, error: 'Invalid PR link.' };
  if (!which('gh')) return { ok: false, error: 'gh is not installed.' };
  const r = await gh(cwd, ['pr', 'ready', url], 30_000);
  if (r.code === 0 && !r.timedOut) return { ok: true };
  // Already ready is the outcome we want.
  if (/already .*ready|is not a draft/i.test(`${r.stderr}${r.stdout}`)) return { ok: true };
  return { ok: false, error: `gh pr ready failed: ${firstLine(r.stderr || r.stdout)}` };
}

export const githubCi: CiPort = { read: readPrCi, markReady: markPrReady };

export type CiVerdict =
  | { kind: 'pending' }
  | { kind: 'pass'; gate: PrCheck[]; noChecks: boolean }
  | { kind: 'fail'; failed: PrCheck[] }
  | { kind: 'moved'; head: string }
  | { kind: 'closed' };

/**
 * What one reading means for the commit the mission pushed. Only the checks the base branch
 * requires gate (all of them when it requires none). A PR head the mission did not push stops
 * everything; a PR with no checks at all passes once `noChecksGraceMs` has gone by since the push.
 */
export function ciVerdict(status: Extract<PrCiStatus, { ok: true }>, pushedSha: string, waitedMs: number, noChecksGraceMs: number): CiVerdict {
  if (status.state !== 'OPEN') return { kind: 'closed' };
  if (status.head.toLowerCase() !== pushedSha.toLowerCase()) return { kind: 'moved', head: status.head };
  const required = status.checks.filter((c) => c.required);
  const gate = required.length ? required : status.checks;
  const failed = gate.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel');
  if (failed.length) return { kind: 'fail', failed };
  if (!gate.length) return waitedMs >= noChecksGraceMs ? { kind: 'pass', gate, noChecks: true } : { kind: 'pending' };
  if (gate.some((c) => c.bucket === 'pending')) return { kind: 'pending' };
  return { kind: 'pass', gate, noChecks: false };
}
