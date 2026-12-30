/** Working-tree git status, diffs, revert, staging, range evidence, and commit helpers. */
import path from 'node:path';
import type { GitFileStatus, GitSummary } from '../../shared/types';
import { PRIVATE_FILE_ERROR, type BotPrivateFiles } from '../bots/private-files';
import { isOutsideWorkspace, requiresPathApproval } from '../harness/permissions';
import { diskFs as fs } from '../util/disk-fs';
import { makeFileChange } from '../util/file-changes';
import { canonicalDir, failure, git, gitRoot, readCapped, timedOut, withRepoGitMutex } from './exec';
import { SingleFlight } from './singleflight';

const summaryFlight = new SingleFlight<GitSummary>();
const diffFlight = new SingleFlight<{ diff: string; error?: string }>();

/** A large diff deserves more headroom than status probes; a timeout still surfaces instead of truncating. */
const DIFF_TIMEOUT_MS = 60_000;
/** Cap the bytes read into the main process just to count untracked lines or synthesize a diff. */
const MAX_UNTRACKED_COUNT_BYTES = 512 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 500_000;
const MAX_SINGLE_FILE_DIFF_BYTES = 2_000_000;
/** A PR reflection reads a bounded patch, not the whole change; the commits carry the rest. */
const MAX_PR_DIFF_CHARS = 12_000;

const diffTimeoutMessage = (): string => 'git diff timed out — the changes are too large to render here. Use the terminal for the full diff.';

/**
 * Lines in a file's text the way `git diff --numstat` counts them: the final newline ends the last
 * line rather than starting another, so an untracked file reads the same as once it is added.
 */
function lineCount(text: string): number {
  if (!text) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

// Even a literal Git pathspec matches descendants of a directory. Limit a checked path
// to that one file, including when HEAD and the index disagree about its type.
function singleFilePathspec(selected: string): string[] {
  const glob = selected.replace(/[\\*?[\]]/g, (character) => character === '\\' ? '\\\\' : `[${character}]`);
  return [`:(literal)${selected}`, `:(exclude,glob)${glob}/**`];
}

/** Resolve one repository-relative path to the absolute path the filesystem uses and the
 *  POSIX-style relative path Git receives, from the same input. */
function repoPath(root: string, file: string): { abs: string; rel: string } {
  const abs = path.resolve(root, file);
  return { abs, rel: path.relative(root, abs).split(path.sep).join('/') };
}

/** Decode a C-quoted Git status path (`core.quotePath` escapes tabs, control bytes and non-ASCII). */
function unquoteGitPath(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"'))) return p;
  const chars = Array.from(p.slice(1, -1));
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === undefined) continue;
    if (ch === '\\') {
      const next = chars[i + 1];
      if (next === undefined) { bytes.push(92); continue; }
      if (next >= '0' && next <= '7') {
        let oct = next;
        i++;
        while (oct.length < 3) {
          const digit = chars[i + 1];
          if (digit === undefined || digit < '0' || digit > '7') break;
          oct += digit;
          i++;
        }
        bytes.push(parseInt(oct, 8));
        continue;
      }
      const mapped = simple[next];
      if (mapped !== undefined) { bytes.push(mapped); i++; continue; }
      bytes.push(...Buffer.from(next, 'utf8'));
      i++;
      continue;
    }
    bytes.push(...Buffer.from(ch, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

export async function gitSummary(cwd: string, policy?: BotPrivateFiles): Promise<GitSummary> {
  const key = `${await canonicalDir(cwd)}\u0000${policy ? 'p' : 'n'}`;
  return summaryFlight.run(key, () => gitSummaryUncached(cwd, policy));
}

async function gitSummaryUncached(cwd: string, policy?: BotPrivateFiles): Promise<GitSummary> {
  const root = await gitRoot(cwd);
  if (!root) return { isRepo: false, files: [] };
  const [branch, status, numstat, upstream] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(cwd, ['status', '--porcelain=v1', ...(policy ? ['-z'] : []), '--untracked-files=all', '--no-renames']),
    git(cwd, ['diff', '--numstat', 'HEAD']),
    git(cwd, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
  ]);
  const base = { isRepo: true as const, root, branch: branch.code === 0 ? branch.stdout.trim() || undefined : undefined };
  // A partial status list is not usable: report the failure instead of rendering a subset of files.
  if (status.truncated) return { ...base, files: [], error: 'git status output was truncated — the change list is too large to display.' };
  if (status.code !== 0) {
    return { ...base, files: [], error: timedOut(status) ? 'git status timed out — the change list could not be loaded. Refresh to retry.' : `git status failed: ${failure(status)}` };
  }
  const counts = new Map<string, { additions: number; deletions: number }>();
  // On unborn branches numstat exits non-zero with no output, which is benign; only a timeout means bad counts.
  if (!timedOut(numstat)) {
    for (const line of numstat.stdout.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (m) counts.set(m[3].trim(), { additions: m[1] === '-' ? 0 : Number(m[1]), deletions: m[2] === '-' ? 0 : Number(m[2]) });
    }
  }
  const files: GitFileStatus[] = [];
  for (const raw of status.stdout.split(policy ? '\0' : '\n')) {
    if (!raw.trim()) continue;
    const x = raw[0];
    const y = raw[1];
    let p = policy ? raw.slice(3) : raw.slice(3).trim();
    if (!policy) p = unquoteGitPath(p);
    if (await policy?.blocks(path.join(root, p))) continue;
    const code = (y !== ' ' ? y : x) as GitFileStatus['status'];
    const st: GitFileStatus['status'] = code === '?' ? '?' : (['M', 'A', 'D', 'R', 'U', 'C', 'T'].includes(code) ? code : 'M') as GitFileStatus['status'];
    const c = counts.get(p);
    let additions = c?.additions;
    if (st === '?' && additions === undefined) {
      const content = await readCapped(path.join(root, p), MAX_UNTRACKED_COUNT_BYTES, policy);
      if (content !== undefined) additions = lineCount(content);
    }
    files.push({ path: p, status: st, staged: x !== ' ' && x !== '?', additions, deletions: c?.deletions });
  }
  let ahead: number | undefined;
  let behind: number | undefined;
  if (upstream.code === 0) {
    const m = upstream.stdout.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) {
      ahead = Number(m[1]);
      behind = Number(m[2]);
    }
  }
  const error = timedOut(numstat) ? 'Line counts are unavailable: git diff --numstat timed out.' : undefined;
  return { ...base, files, ahead, behind, ...(error ? { error } : {}) };
}

export async function gitDiff(cwd: string, file?: string, staged = false, policy?: BotPrivateFiles): Promise<{ diff: string; error?: string }> {
  const key = `${await canonicalDir(cwd)}\u0000${file ?? ''}\u0000${staged ? '1' : '0'}\u0000${policy ? 'p' : 'n'}`;
  return diffFlight.run(key, () => gitDiffUncached(cwd, file, staged, policy));
}

async function gitDiffUncached(cwd: string, file?: string, staged = false, policy?: BotPrivateFiles): Promise<{ diff: string; error?: string }> {
  const refs = staged ? ['--cached'] : ['HEAD'];
  // --no-relative keeps pathnames root-relative even with diff.relative configured. The patch
  // still uses the caller's cwd and Git settings. Resolve the root alongside this metadata probe.
  const [root, changes] = await Promise.all([
    gitRoot(cwd),
    policy && !file ? git(cwd, ['diff', '--name-status', '-z', '--no-relative', ...refs], DIFF_TIMEOUT_MS) : undefined
  ]);
  if (!root) return { diff: '' };
  if (file) {
    if (isOutsideWorkspace(root, file, path)) return { diff: 'Path outside workspace' };
    const { abs, rel } = repoPath(root, file);
    if (!rel) return { diff: 'Path outside workspace' };
    if (policy && await policy.blocks(abs)) return { diff: '', error: PRIVATE_FILE_ERROR };
    const target = singleFilePathspec(rel);
    const tracked = await git(root, ['ls-files', '--error-unmatch', '--', ...target]);
    if (timedOut(tracked)) return { diff: '', error: `git timed out while checking ${file}.` };
    if (tracked.truncated) return { diff: '', error: `git output was truncated while checking ${file}.` };
    if (tracked.code !== 0 && tracked.code !== 1) return { diff: '', error: `git could not check ${file}: ${failure(tracked)}` };
    if (tracked.code === 1) {
      // Untracked: read follows links, so refuse a path that resolves outside the repository.
      if (await requiresPathApproval(root, abs)) return { diff: 'Path outside workspace' };
      const content = await readCapped(abs, MAX_SINGLE_FILE_DIFF_BYTES, policy);
      if (content === undefined) return { diff: '', error: `Binary or very large file: ${file}` };
      return { diff: makeFileChange(root, rel, null, content, { oldFileName: '/dev/null' }).diff ?? '' };
    }
    const r = await git(root, ['diff', ...refs, '--', ...target], DIFF_TIMEOUT_MS);
    if (timedOut(r)) return { diff: '', error: diffTimeoutMessage() };
    if (r.truncated) return { diff: '', error: `Diff output was truncated; narrow the change or select a smaller file: ${file}` };
    return { diff: r.stdout };
  }
  const truncation = 'Diff output was truncated; select a file or narrow the change.';
  const listUntracked = () => git(policy ? root : cwd, ['ls-files', ...(policy ? ['-z'] : []), '--others', '--exclude-standard']);
  let untrackedProbe: ReturnType<typeof listUntracked> | undefined;
  if (policy && changes) {
    if (timedOut(changes)) return { diff: '', error: diffTimeoutMessage() };
    if (changes.truncated) return { diff: '', error: truncation };
    if (changes.code !== 0) {
      const head = staged ? undefined : await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (head?.code !== 1 || head.truncated || timedOut(head)) return { diff: '', error: `git diff failed: ${failure(changes)}` };
    }
    const fields = changes.stdout.split('\0');
    for (let i = 0; i < fields.length - 1;) {
      const status = fields[i++];
      const paths = status?.startsWith('R') || status?.startsWith('C') ? 2 : 1;
      for (let n = 0; n < paths; n++) {
        const name = fields[i++];
        if (name && await policy.blocks(path.join(root, name))) return { diff: '', error: PRIVATE_FILE_ERROR };
      }
    }
    untrackedProbe = listUntracked();
  }
  const r = await git(cwd, ['diff', ...refs], DIFF_TIMEOUT_MS);
  if (timedOut(r)) return { diff: '', error: diffTimeoutMessage() };
  if (r.truncated) return { diff: '', error: truncation };
  const maxDiffBytes = 2_000_000;
  const maxUntrackedFiles = 200;
  const budgetError = 'Combined diff limit reached — select an individual file to view the remaining changes.';
  let out = r.stdout;
  let outputBytes = Buffer.byteLength(out, 'utf8');
  // Never slice a tracked patch to make it fit the aggregate preview.
  if (outputBytes > maxDiffBytes) return { diff: '', error: budgetError };
  let candidates = 0;
  // Bound both total patch bytes and file reads, not just each untracked file's size.
  const untracked = await (untrackedProbe ?? listUntracked());
  if (timedOut(untracked)) return { diff: out, error: 'The untracked-file list timed out — new files may be missing from this diff.' };
  if (untracked.truncated) return { diff: out, error: 'The untracked-file list was truncated — new files may be missing from this diff.' };
  const untrackedPaths = policy ? untracked.stdout.split('\0') : untracked.stdout.split('\n').map((s) => s.trim());
  for (const f of untrackedPaths.filter(Boolean)) {
    if (await policy?.blocks(path.join(root, f))) continue;
    if (candidates++ >= maxUntrackedFiles || outputBytes >= maxDiffBytes) return { diff: out, error: budgetError };
    const content = await readCapped(path.join(root, f), MAX_UNTRACKED_DIFF_BYTES, policy);
    if (content === undefined) continue;
    const patch = makeFileChange(root, f, null, content, { oldFileName: '/dev/null' }).diff ?? '';
    const patchBytes = Buffer.byteLength(patch, 'utf8');
    if (outputBytes + patchBytes > maxDiffBytes) return { diff: out, error: budgetError };
    out += patch;
    outputBytes += patchBytes;
  }
  return { diff: out };
}

export async function gitRevertFile(cwd: string, file: string, policy?: BotPrivateFiles): Promise<{ ok: boolean; error?: string }> {
  const root = await gitRoot(cwd);
  if (!root) return { ok: false, error: 'Not a git repository' };
  if (isOutsideWorkspace(root, file, path)) return { ok: false, error: 'Path outside workspace' };
  const { abs, rel } = repoPath(root, file);
  if (!rel) return { ok: false, error: 'Path outside workspace' };
  let stat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
  try {
    stat = await fs.lstat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, error: `could not inspect ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (stat?.isDirectory()) return { ok: false, error: 'Only a single file can be discarded.' };
  if (policy && await policy.blocks(abs)) return { ok: false, error: PRIVATE_FILE_ERROR };
  const target = singleFilePathspec(rel);
  const tracked = await git(root, ['ls-files', '--error-unmatch', '--', ...target]);
  // Only a definite "not tracked" (exit 1) may delete: a timeout or other failure must never
  // fall through to removing what might be a tracked file.
  if (timedOut(tracked) || tracked.truncated || (tracked.code !== 0 && tracked.code !== 1)) {
    return { ok: false, error: `git could not check ${file}: ${timedOut(tracked) ? 'timed out' : failure(tracked)}` };
  }
  if (tracked.code === 1) {
    // Removing follows links in parent folders, never the last one (a link is removed itself).
    if (await requiresPathApproval(root, path.dirname(abs))) return { ok: false, error: 'Path outside workspace' };
    try {
      await fs.rm(abs, { force: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }
  const r = await git(root, ['checkout', 'HEAD', '--', ...target]);
  return r.code === 0 ? { ok: true } : { ok: false, error: r.stderr || r.stdout };
}

type StageResult = { ok: true } | { ok: false; error: string; refused?: true };
const privateStagingRefusal = (): StageResult => ({ ok: false, error: PRIVATE_FILE_ERROR, refused: true });

async function stageAll(cwd: string, policy?: BotPrivateFiles): Promise<StageResult> {
  const root = policy ? await gitRoot(cwd) : null;
  let exclusions: string[] = [];
  if (root && policy) {
    let namespace: Awaited<ReturnType<BotPrivateFiles['stagingExclusions']>>;
    try {
      namespace = await policy.stagingExclusions(root);
    } catch {
      return privateStagingRefusal();
    }
    exclusions = namespace.pathspecs;
    const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
    if (status.code !== 0) {
      const detail = status.truncated ? 'git status output was truncated.' : failure(status);
      return { ok: false, error: `Could not check changes before staging: ${detail}`, refused: true };
    }
    if (status.truncated) {
      // Without the full change list, continue only if the store cannot have hard-link aliases.
      const aliases = await policy.aliasState();
      if (aliases !== 'alias-free' && aliases !== 'missing') return privateStagingRefusal();
      if (exclusions.length) {
        // Exclusions cannot remove an existing staged change. Check the namespace separately.
        const includes = exclusions.map((spec) => spec.replace(':(exclude,', ':('));
        const staged = await git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--', ...includes]);
        if (staged.code !== 0 || staged.truncated || staged.stdout.split('\0').some((name) => name && namespace.reserves(path.join(root, name)))) {
          return privateStagingRefusal();
        }
      }
    }
    for (const entry of status.truncated ? [] : status.stdout.split('\0').filter(Boolean)) {
      const target = path.join(root, entry.slice(3));
      if (namespace.reserves(target)) {
        // Excludes prevent future adds, but an already-staged private change could still commit.
        if (entry[0] !== ' ' && entry[0] !== '?') return privateStagingRefusal();
      } else if (await policy.blocks(target)) return privateStagingRefusal();
    }
  }
  // Use exclusions even if no reserved file exists yet: an atomic save may start during add.
  const r = await git(exclusions.length ? (root ?? cwd) : cwd, ['add', '-A', ...(exclusions.length ? ['--', ...exclusions] : [])]);
  return r.code === 0 ? { ok: true } : { ok: false, error: failure(r) };
}

export async function gitStageAll(cwd: string, policy?: BotPrivateFiles): Promise<{ ok: boolean; error?: string }> {
  const result = await stageAll(cwd, policy);
  return result.ok ? result : { ok: false, error: result.error };
}

/** Commits and a bounded patch between `base` and `head` (or HEAD), for a PR reflection. */
export async function gitRangeEvidence(cwd: string, base: string, head?: string): Promise<{ commits: string[]; diff: string }> {
  if (!(await gitRoot(cwd))) return { commits: [], diff: '' };
  const range = head ? `${base}...${head}` : `${base}...HEAD`;
  const log = await git(cwd, ['log', '--oneline', '-n', '40', range]);
  const patch = await git(cwd, ['diff', '-U1', range], DIFF_TIMEOUT_MS);
  const commits = log.code === 0 && !log.truncated ? log.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  const text = patch.stdout ?? '';
  return { commits, diff: text.length > MAX_PR_DIFF_CHARS ? `${text.slice(0, MAX_PR_DIFF_CHARS)}\n…(truncated)` : text };
}

export async function gitCommit(cwd: string, message: string, policy?: BotPrivateFiles, { initial = false } = {}): Promise<{ ok: boolean; output: string }> {
  return withRepoGitMutex(cwd, 'commit', async () => {
    if (initial) {
      if (!await gitRoot(cwd)) return { ok: false, output: 'Not a git repository' };
      const head = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (head.code === 0) return { ok: false, output: 'This repository already has commits.' };
    }
    const stage = await stageAll(cwd, policy);
    if (!stage.ok && stage.refused) return { ok: false, output: stage.error };
    // A failed add can leave a usable index. Let Git commit what was already staged.
    const r = await git(cwd, ['commit', ...(initial ? ['--allow-empty'] : []), '-m', initial ? message.trim() || 'Initial commit' : message]);
    return { ok: r.code === 0, output: (r.stdout + r.stderr).trim() || (initial ? (r.code === 0 ? 'Created the initial commit.' : 'git commit failed') : '') };
  });
}
