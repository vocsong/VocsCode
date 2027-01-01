/** Shared git/gh subprocess runners, path helpers, per-repo mutation mutex, and logging for `src/main/git/*`. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import path from 'node:path';
import type { BotPrivateFiles } from '../bots/private-files';
import type { DiagnosticsLogger } from '../diagnostics';
import type { Logger } from '../log';
import { runCapture, which, type CaptureResult } from '../runtime';
import { disk, diskFs as fs } from '../util/disk-fs';
import { SingleFlight } from './singleflight';

const gitRootFlight = new SingleFlight<string | null>();
/** Re-entrancy tracker so compound `withRepoGitMutex` scopes do not deadlock on inner `git()` calls. */
const heldRepoMutexes = new AsyncLocalStorage<Set<string>>();
/** Per canonical common `.git` dir FIFO tail queue serializing mutating Git operations. */
const repoMutexTails = new Map<string, Promise<void>>();

export const gitBin = () => which('git') ?? 'git';
export const ghBin = () => which('gh');

export const BASE_BRANCHES = ['develop', 'master', 'main'];
export const BRANCH_NAME_RE = /^[\w][\w./-]*$/;
export const GH_REQUIRED = 'GitHub CLI (gh) is required — install it and run `gh auth login`.';

/** Module-level on purpose: these helpers are plain functions called from many places, and the log is one. */
let gitLog: Logger = () => undefined;
let gitDiagnostics: DiagnosticsLogger | null = null;

/** Routes git/gh diagnostics (timeouts, non-zero exits) into the main log. Off until the host calls it. */
export function setGitLog(log: Logger): void {
  gitLog = log;
}

/** Routes structured Git mutex/worktree spans into `logs/diagnostics.jsonl`. */
export function setGitDiagnostics(diagnostics: DiagnosticsLogger | null): void {
  gitDiagnostics = diagnostics;
}

export function logGit(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
  gitLog(level, message);
}

/** Global options that take a separate following argument before the Git subcommand. */
const GLOBAL_VALUE_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

const ALWAYS_MUTATING_SUBCOMMANDS = new Set([
  'add',
  'am',
  'apply',
  'bisect',
  'checkout',
  'cherry-pick',
  'clean',
  'commit',
  'commit-tree',
  'fetch',
  'gc',
  'init',
  'merge',
  'mv',
  'notes',
  'pack-refs',
  'prune',
  'pull',
  'push',
  'read-tree',
  'rebase',
  'repack',
  'reset',
  'revert',
  'rm',
  'stash',
  'submodule',
  'switch',
  'update-index',
  'update-ref',
  'write-tree'
]);

const MUTATING_WORKTREE_SUBCOMMANDS = new Set(['add', 'remove', 'prune', 'move', 'lock', 'unlock', 'repair']);
const MUTATING_REMOTE_SUBCOMMANDS = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'set-branches', 'prune', 'update']);
const READ_BRANCH_FLAGS = new Set(['--list', '-l', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose']);
const MUTATING_BRANCH_FLAGS = new Set(['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description']);
const READ_CONFIG_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', '--show-origin', '--show-scope', '--name-only']);

/** Classifies whether a Git argv mutates repository or index state and therefore must acquire the per-repo mutex. */
export function isMutatingGitArgs(args: readonly string[]): { mutating: boolean; operation: string } {
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (!token || !token.startsWith('-')) break;
    if (GLOBAL_VALUE_FLAGS.has(token)) {
      i += 2;
      continue;
    }
    i++;
  }
  const cmd = args[i];
  if (!cmd) return { mutating: false, operation: 'git' };
  const rest = args.slice(i + 1);
  if (ALWAYS_MUTATING_SUBCOMMANDS.has(cmd)) return { mutating: true, operation: `git.${cmd}` };
  if (cmd === 'worktree') {
    const sub = rest.find((arg) => !arg.startsWith('-')) ?? '';
    return { mutating: MUTATING_WORKTREE_SUBCOMMANDS.has(sub), operation: sub ? `git.worktree.${sub}` : 'git.worktree' };
  }
  if (cmd === 'remote') {
    const sub = rest.find((arg) => !arg.startsWith('-')) ?? '';
    return { mutating: MUTATING_REMOTE_SUBCOMMANDS.has(sub), operation: sub ? `git.remote.${sub}` : 'git.remote' };
  }
  if (cmd === 'branch') {
    if (rest.some((arg) => MUTATING_BRANCH_FLAGS.has(arg))) return { mutating: true, operation: 'git.branch' };
    if (rest.length === 0 || rest.some((arg) => READ_BRANCH_FLAGS.has(arg))) return { mutating: false, operation: 'git.branch' };
    const positionals = rest.filter((arg) => !arg.startsWith('-'));
    return { mutating: positionals.length > 0, operation: 'git.branch' };
  }
  if (cmd === 'config') {
    if (rest.some((arg) => READ_CONFIG_FLAGS.has(arg))) return { mutating: false, operation: 'git.config' };
    return { mutating: rest.length > 0, operation: 'git.config' };
  }
  if (cmd === 'symbolic-ref') {
    if (rest.includes('-d') || rest.includes('--delete')) return { mutating: true, operation: 'git.symbolic-ref' };
    const positionals = rest.filter((arg) => !arg.startsWith('-'));
    return { mutating: positionals.length >= 2, operation: 'git.symbolic-ref' };
  }
  if (cmd === 'tag') {
    if (rest.length === 0 || rest.some((arg) => arg === '-l' || arg === '--list' || arg === '-v' || arg === '--verify')) {
      return { mutating: false, operation: 'git.tag' };
    }
    return { mutating: true, operation: 'git.tag' };
  }
  return { mutating: false, operation: `git.${cmd}` };
}

export type GitRun = { code: number | null; stdout: string; stderr: string; timedOut?: boolean; truncated?: boolean };
/** `commit`: what a merge made of it, if GitHub said. */
export type PrResult = { ok: boolean; url?: string; output?: string; commit?: string };

/** runCapture marks a killed process with timedOut; legacy fakes only carry the stderr marker. */
export const timedOut = (r: GitRun): boolean => r.timedOut === true || (r.code === null && /timed out after \d+ms/.test(r.stderr));

export const failure = (r: GitRun): string => (r.stderr || r.stdout).trim() || `git exited with ${r.code ?? 'no status'}`;

/** The first line of a failure message, capped for the log. */
const firstLine = (text: string): string => (text.split('\n')[0] ?? '').slice(0, 300);

/** Enough of the argv to identify the command; commit messages and long refspecs are cut. */
export function describeArgs(args: string[]): string {
  const s = args.join(' ');
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
}

/** Reads a file only when it is small enough; a multi-GB artifact is never buffered just to be sized. */
export async function readCapped(file: string, maxBytes: number, policy?: BotPrivateFiles): Promise<string | undefined> {
  try {
    if (policy) {
      if (await policy.blocks(file) || !(await fs.stat(file)).isFile()) return undefined;
      const flags = process.platform === 'win32' ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW;
      const handle = await fs.open(await fs.realpath(file), constants.O_RDONLY | flags);
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.size > BigInt(maxBytes) || await policy.blocks(file, opened)) return undefined;
        const bytes = Buffer.alloc(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return bytes.toString('utf8', 0, offset);
      } finally {
        await handle.close();
      }
    }
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function runGitRaw(cwd: string, args: string[], timeoutMs = 20_000): Promise<GitRun> {
  const r = await runCapture(gitBin(), args, { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  // Probes fail routinely (no repo, unborn branch, no upstream), so a non-zero exit is debug; a
  // timeout means the panel showed a partial or empty result and deserves a visible line.
  if (timedOut(r)) gitLog('warn', `git ${describeArgs(args)} in ${cwd} timed out after ${timeoutMs}ms`);
  else if (r.code !== 0) gitLog('debug', `git ${describeArgs(args)} in ${cwd} exited ${r.code ?? 'null'}: ${firstLine(failure(r))}`);
  return r;
}

/**
 * Resolves the canonical repository common `.git` directory for `cwd` (mapping the main checkout
 * and every linked worktree of the same repo to one key). Fast-paths direct `.git` inspection and
 * falls back to `git rev-parse --git-common-dir` for nested subdirectories or bare repos.
 */
export async function gitCommonDir(cwd: string): Promise<string | null> {
  const start = path.resolve(cwd);
  try {
    const startStat = await fs.lstat(start);
    if (!startStat.isDirectory()) return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    gitLog('debug', `gitCommonDir stat failed for ${cwd}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  let cursor = start;
  while (true) {
    const dotGit = path.join(cursor, '.git');
    try {
      const stat = await fs.lstat(dotGit);
      if (stat.isDirectory()) return await canonicalDir(dotGit);
      if (stat.isFile()) {
        const content = await fs.readFile(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match?.[1]) {
          const gitDir = path.resolve(cursor, match[1].trim());
          try {
            const commonRel = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
            if (commonRel) return await canonicalDir(path.resolve(gitDir, commonRel));
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
              gitLog('debug', `gitCommonDir commondir read failed for ${gitDir}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          return await canonicalDir(gitDir);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        gitLog('debug', `gitCommonDir .git stat failed for ${cursor}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const probe = await runGitRaw(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 10_000);
  if (probe.code !== 0 || probe.truncated) return null;
  const resolved = probe.stdout.trim();
  return resolved ? canonicalDir(path.resolve(cwd, resolved)) : null;
}

/**
 * Serializes mutating Git operations per canonical common `.git` directory so concurrent sessions
 * and worktrees in the same repository cannot race on `.git/index.lock` or `.git/worktrees/`.
 * Re-entrant within the same async call chain via `AsyncLocalStorage`, and emits structured
 * `worktree` diagnostic spans for lock wait + execution duration.
 */
export async function withRepoGitMutex<T>(cwd: string, operation: string, fn: () => Promise<T>): Promise<T> {
  const key = (await gitCommonDir(cwd)) ?? (await canonicalDir(cwd));
  const held = heldRepoMutexes.getStore();
  if (held?.has(key)) return fn();

  const enqueuedAt = performance.now();
  const previous = repoMutexTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  repoMutexTails.set(key, tail);

  await previous;
  const startedAt = performance.now();
  const waitMs = Math.max(0, Math.round(startedAt - enqueuedAt));
  let ok = true;
  let errorDetail: string | undefined;
  const nextHeld = new Set(held ?? []);
  nextHeld.add(key);
  try {
    return await heldRepoMutexes.run(nextHeld, fn);
  } catch (error) {
    ok = false;
    errorDetail = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const runMs = Math.max(0, Math.round(performance.now() - startedAt));
    const durationMs = waitMs + runMs;
    release();
    if (repoMutexTails.get(key) === tail) repoMutexTails.delete(key);
    gitDiagnostics?.emit({
      level: ok ? 'info' : 'warn',
      subsystem: 'worktree',
      event: 'git.mutex',
      durationMs,
      ok,
      meta: {
        operation,
        waitMs,
        runMs,
        contended: waitMs > 0,
        ...(errorDetail ? { error: errorDetail } : {})
      }
    });
  }
}

export async function git(cwd: string, args: string[], timeoutMs = 20_000): Promise<GitRun> {
  const classification = isMutatingGitArgs(args);
  if (classification.mutating) {
    return withRepoGitMutex(cwd, classification.operation, () => runGitRaw(cwd, args, timeoutMs));
  }
  return runGitRaw(cwd, args, timeoutMs);
}

/** Runs the GitHub CLI; `input` is written to its stdin (for `--body-file -`). */
export async function gh(cwd: string | undefined, args: string[], timeoutMs = 120_000, input?: string): Promise<CaptureResult> {
  const r = await runCapture(ghBin() ?? 'gh', args, { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...(input !== undefined ? { input } : {}) });
  // gh talks to GitHub: a timeout or a non-zero exit here is the reason a PR badge or list is missing.
  const location = cwd ? ` in ${cwd}` : '';
  if (timedOut(r)) gitLog('warn', `gh ${describeArgs(args)}${location} timed out after ${timeoutMs}ms`);
  else if (r.code !== 0) gitLog('debug', `gh ${describeArgs(args)}${location} exited ${r.code ?? 'null'}: ${firstLine(failure(r))}`);
  return r;
}

export async function gitRoot(cwd: string): Promise<string | null> {
  const key = process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd);
  return gitRootFlight.run(key, async () => {
    const r = await git(cwd, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0 || r.truncated) return null;
    return r.stdout.trim().replace(/\//g, path.sep);
  });
}

type FolderHead = { branch?: string; detached?: boolean };
/** Git's answer for each folder, and the HEAD file it was given for. */
const folderHeads = new Map<string, { head: string; answer: FolderHead }>();

/**
 * The HEAD file Git reads for this folder, as its path and content. Null when no folder above it is
 * a repository; undefined when only Git can say (an unreadable, linked or reftable HEAD, a bare one).
 */
async function readFolderHead(cwd: string): Promise<string | null | undefined> {
  if (process.env.GIT_DIR) return undefined;
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  };
  try {
    for (let dir = await fs.realpath(cwd); ; dir = path.dirname(dir)) {
      const dotGit = path.join(dir, '.git');
      const found = await fs.stat(dotGit).catch(missing);
      if (found) {
        const link = found.isDirectory() ? undefined : /^gitdir: (.+?)[\r\n]*$/.exec(await fs.readFile(dotGit, 'utf8'))?.[1];
        if (!found.isDirectory() && !link) return undefined;
        const file = path.join(link ? path.resolve(dir, link) : dotGit, 'HEAD');
        // An old-style HEAD is a link to the branch's file, so its content doesn't name the branch.
        if (!(await fs.lstat(file)).isFile()) return undefined;
        const content = await fs.readFile(file, 'utf8');
        return content.trim() && !content.includes('refs/heads/.invalid') ? `${file}\n${content}` : undefined;
      }
      if (await fs.stat(path.join(dir, 'HEAD')).catch(missing)) return undefined;
      if (path.dirname(dir) === dir) return null;
    }
  } catch {
    return undefined;
  }
}

/**
 * The branch checked out in this exact folder, including unborn branches and linked worktrees. The
 * sidebar asks every few seconds, so Git is started only when HEAD isn't the one it last answered for.
 */
export async function gitFolderBranch(cwd: string): Promise<FolderHead> {
  const head = await readFolderHead(cwd);
  if (head === null) return {};
  const known = folderHeads.get(cwd);
  if (head && known?.head === head) return { ...known.answer };
  const answer = await askFolderBranch(cwd);
  // A checkout while Git ran could pair its answer with the other HEAD.
  if (head && answer.branch && (await readFolderHead(cwd)) === head) folderHeads.set(cwd, { head, answer });
  else folderHeads.delete(cwd);
  return { ...answer };
}

async function askFolderBranch(cwd: string): Promise<FolderHead> {
  const branch = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch.code === 0 && branch.stdout.trim()) return { branch: branch.stdout.trim() };
  const head = await git(cwd, ['rev-parse', '--verify', '--short', 'HEAD']);
  return head.code === 0 ? { branch: head.stdout.trim(), detached: true } : {};
}

/** A directory's real long path for comparison: links resolved, 8.3 short names expanded, case folded on Windows. */
export async function canonicalDir(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  const real = await new Promise<string>((resolve) => disk.realpath.native(resolved, (error, out) => resolve(error ? resolved : out)));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
