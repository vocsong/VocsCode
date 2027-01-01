/**
 * Unified session + Vocs Bots worktree lifecycle manager and orphan janitor.
 *
 * Enforces three invariants across regular desktop sessions and bot jobs:
 * 1. Per-session runtime/temp directories (`<userData>/sessions/<id>/tmp`) are cleaned immediately
 *    on session end/archive/delete via junction/symlink-safe `removeTree` + `diskFs`.
 * 2. Clean, merged, unowned app-managed worktrees under `.vocs-code/worktrees/` are auto-pruned
 *    after a configurable grace window (default 24 hours).
 * 3. Dirty or unmerged orphans are NEVER auto-deleted — they remain untouched for Leftovers, and
 *    explicit force-drops save a 30-day Git restore point (`refs/vocs-code/restore/*`) first.
 */
import path from 'node:path';
import type { BotRestorePoint } from '../shared/bots';
import type { SessionMeta } from '../shared/types';
import {
  branchMovedAt,
  checkoutState,
  deleteBranch,
  isAncestor,
  isHalfRemoved,
  LandedChanges,
  lastUsedAt,
  listWorktrees,
  projectBase,
  registeredAt,
  removeCheckout,
  saveRestorePoint
} from './bots/worktrees';
import type { DiagnosticsLogger } from './diagnostics';
import { removeWorktree } from './git';
import { git, gitCommonDir, gitRoot } from './git/exec';
import type { Logger } from './log';
import { cleanSessionTempDir } from './session-env';
import { errorMessage } from './util/async';
import { diskFs, onDisk } from './util/disk-fs';
import { isWithin, pathKey } from './util/paths';
import { canonicalCwdKey } from './worktree-leases';

const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_JANITOR_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_JANITOR_STARTUP_DELAY_MS = 30_000;

const PROTECTED_BRANCHES = new Set(['develop', 'main', 'master']);

export interface WorktreeOwnerSnapshot {
  folders: readonly string[];
  branches: readonly string[];
}

export type OrphanWorktreeReason =
  | 'clean_merged_orphan'
  | 'in_use'
  | 'unmanaged'
  | 'locked'
  | 'recent'
  | 'dirty'
  | 'unmerged'
  | 'mid_operation'
  | 'unreadable'
  | 'no_base'
  | 'error';

export interface OrphanWorktreeDecision {
  root: string;
  path: string;
  branch?: string;
  head: string;
  action: 'pruned' | 'kept';
  reason: OrphanWorktreeReason;
  detail?: string;
}

export interface OrphanJanitorResult {
  pruned: OrphanWorktreeDecision[];
  kept: OrphanWorktreeDecision[];
  cleanedTempDirs: number;
}

export interface ForceDropWorktreeOptions {
  projectRoot: string;
  wtPath: string;
  branch?: string;
  label?: string;
  sessionId?: string;
  recordRestorePoint?: (point: BotRestorePoint) => Promise<void>;
  diagnostics?: DiagnosticsLogger;
  log?: Logger;
  now?: () => number;
}

export interface ForceDropWorktreeResult {
  restorePoint?: BotRestorePoint;
  restorePointError?: string;
}

/**
 * Force-removes a worktree after saving a 30-day Git restore point (`refs/vocs-code/restore/*`)
 * whenever the checkout holds uncommitted changes or unmerged commits.
 */
export async function forceDropWorktree(options: ForceDropWorktreeOptions): Promise<ForceDropWorktreeResult> {
  const { projectRoot, wtPath, branch, sessionId, recordRestorePoint, diagnostics, log } = options;
  const now = options.now ?? Date.now;
  let restorePoint: BotRestorePoint | undefined;
  let restorePointError: string | undefined;

  const root = await gitRoot(projectRoot);
  if (root && (await onDisk(wtPath))) {
    try {
      const headRes = await git(wtPath, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      const head = headRes.code === 0 ? headRes.stdout.trim() : '';
      if (head) {
        const [state, base] = await Promise.all([checkoutState(wtPath), projectBase(root, undefined, false)]);
        const changed = state.changed ?? [];
        const dirty = changed.length > 0;
        const unmerged = base ? !(await isAncestor(root, head, base.sha)) : false;
        if (dirty || unmerged) {
          const fallbackBranch = branch ?? `restored/${head.slice(0, 8)}`;
          const label = options.label ?? branch ?? path.basename(wtPath);
          const saved = await saveRestorePoint({
            root,
            head,
            branch: fallbackBranch,
            label,
            checkout: wtPath,
            changed,
            now: now()
          });
          restorePoint = saved.point;
          if (recordRestorePoint) {
            try {
              await recordRestorePoint(saved.point);
            } catch (error) {
              log?.('warn', `worktree restore point ${saved.point.id} saved in Git (${saved.point.ref}) but metadata persistence failed: ${errorMessage(error)}`);
            }
          }
          diagnostics?.emit({
            level: 'info',
            subsystem: 'worktree',
            event: 'worktree.restore_point_saved',
            ...(sessionId ? { sessionId } : {}),
            ok: true,
            meta: {
              id: saved.point.id,
              ref: saved.point.ref,
              uncommitted: saved.point.uncommitted,
              dirtyFiles: changed.length,
              unmerged
            }
          });
        }
      }
    } catch (error) {
      restorePointError = errorMessage(error);
      log?.('warn', `could not save restore point before force-removing ${wtPath}: ${restorePointError}`);
      diagnostics?.emit({
        level: 'warn',
        subsystem: 'worktree',
        event: 'worktree.restore_point_failed',
        ...(sessionId ? { sessionId } : {}),
        ok: false,
        meta: { path: wtPath, error: restorePointError }
      });
    }
  }

  await removeWorktree(projectRoot, wtPath, { force: true });
  return {
    ...(restorePoint ? { restorePoint } : {}),
    ...(restorePointError ? { restorePointError } : {})
  };
}

export interface WorktreeLifecycleDeps {
  /** Directory containing per-session folders (`<userData>/sessions`). */
  sessionsRoot: string;
  /** Project roots to scan for orphaned managed worktrees. */
  projectRoots: () => readonly string[];
  /** Stored sessions (used to determine owned worktrees and idle/archived temp cleanup). */
  listSessions: () => readonly Pick<SessionMeta, 'id' | 'cwd' | 'worktreeBranch' | 'archived' | 'status'>[];
  /** Session IDs with a live harness runtime whose temp directories must stay untouched. */
  activeSessionIds?: () => ReadonlySet<string>;
  /** Folders and branches held by open bot jobs and other app profiles. */
  botInUse?: () => Promise<WorktreeOwnerSnapshot>;
  /** Directories currently held by active `cwd` leases. */
  leasedFolders?: () => readonly string[];
  /** Optional GitHub merged-PR heads lookup (used to recognise squash-merged PRs). */
  mergedHeads?: (root: string) => Promise<ReadonlyMap<string, ReadonlySet<string>> | null>;
  /** Persists a newly created 30-day restore point into the shared restore store. */
  recordRestorePoint?: (point: BotRestorePoint) => Promise<void>;
  /** Grace window before a clean merged orphan worktree may be auto-pruned. Defaults to 24h. */
  graceMs?: number;
  /** Periodic janitor interval. Defaults to 6h. */
  intervalMs?: number;
  /** Initial delay after startup before the first sweep. Defaults to 30s. */
  startupDelayMs?: number;
  now?: () => number;
  diagnostics?: DiagnosticsLogger;
  log?: Logger;
}

interface CanonicalOwners {
  folders: Set<string>;
  branches: Set<string>;
}

/** The repository's main checkout, or the candidate's own when the Git directory is kept somewhere else. */
async function mainCheckout(commonDir: string, candidate: string): Promise<string | null> {
  const main = path.basename(commonDir) === '.git' ? await gitRoot(path.dirname(commonDir)) : null;
  return main ?? gitRoot(candidate);
}

/** Whether an owner has this worktree's branch, or works in its folder or anywhere below it. */
function isOwned(owners: CanonicalOwners, entry: { path: string; branch?: string }, entryKey: string): boolean {
  if (entry.branch && owners.branches.has(entry.branch)) return true;
  return [...owners.folders].some((folder) => isWithin(entryKey, folder, { allowRoot: true }) || isWithin(entry.path, folder, { allowRoot: true }));
}

export class WorktreeLifecycleManager {
  private readonly graceMs: number;
  private readonly intervalMs: number;
  private readonly startupDelayMs: number;
  private readonly now: () => number;
  private startupTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<OrphanJanitorResult> | null = null;
  private closed = false;

  constructor(private readonly deps: WorktreeLifecycleDeps) {
    this.graceMs = Math.max(0, deps.graceMs ?? DEFAULT_ORPHAN_GRACE_MS);
    this.intervalMs = Math.max(60_000, deps.intervalMs ?? DEFAULT_JANITOR_INTERVAL_MS);
    this.startupDelayMs = Math.max(0, deps.startupDelayMs ?? DEFAULT_JANITOR_STARTUP_DELAY_MS);
    this.now = deps.now ?? Date.now;
  }

  /** Starts the background orphan janitor (delayed initial sweep + periodic interval). */
  start(): void {
    if (this.closed || this.startupTimer || this.intervalTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.closed) return;
      void this.runSweep().catch((error) => this.deps.log?.('warn', `worktree janitor sweep failed: ${errorMessage(error)}`));
      this.intervalTimer = setInterval(() => {
        if (this.closed) return;
        void this.runSweep().catch((error) => this.deps.log?.('warn', `worktree janitor sweep failed: ${errorMessage(error)}`));
      }, this.intervalMs);
      this.intervalTimer.unref?.();
    }, this.startupDelayMs);
    this.startupTimer.unref?.();
  }

  /** Stops future scheduled sweeps and waits for any active sweep to settle. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch((error: unknown) => {
        this.deps.log?.('debug', `worktree janitor sweep ended with error during close: ${errorMessage(error)}`);
      });
    }
  }

  /** Cleans one session's isolated temp directory (`<sessionsRoot>/<id>/tmp`) safely without following junctions. */
  async cleanSessionTemp(sessionId: string): Promise<boolean> {
    const sessionDir = path.join(this.deps.sessionsRoot, sessionId);
    try {
      const removed = await cleanSessionTempDir(sessionDir);
      if (removed) {
        this.deps.diagnostics?.emit({
          level: 'info',
          subsystem: 'worktree',
          event: 'worktree.temp_cleaned',
          sessionId,
          ok: true
        });
      }
      return removed;
    } catch (error) {
      this.deps.log?.('warn', `[${sessionId}] could not clean session temp dir: ${errorMessage(error)}`);
      this.deps.diagnostics?.emit({
        level: 'warn',
        subsystem: 'worktree',
        event: 'worktree.temp_clean_failed',
        sessionId,
        ok: false,
        meta: { error: errorMessage(error) }
      });
      return false;
    }
  }

  /** Force-drops a worktree while preserving dirty or unmerged work as a 30-day Git restore point. */
  forceDropWorktree(opts: Omit<ForceDropWorktreeOptions, 'recordRestorePoint' | 'diagnostics' | 'log' | 'now'>): Promise<ForceDropWorktreeResult> {
    return forceDropWorktree({
      ...opts,
      recordRestorePoint: this.deps.recordRestorePoint,
      diagnostics: this.deps.diagnostics,
      log: this.deps.log,
      now: this.now
    });
  }

  /** Cleans stale `<sessionsRoot>/<id>/tmp` directories for deleted, archived, or non-running sessions. */
  async cleanStaleSessionTemps(): Promise<number> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await diskFs.readdir(this.deps.sessionsRoot, { withFileTypes: true });
    } catch {
      return 0;
    }
    const sessionsById = new Map(this.deps.listSessions().map((s) => [s.id, s]));
    const liveIds = this.deps.activeSessionIds?.() ?? new Set<string>();
    let cleaned = 0;
    for (const entry of entries) {
      if (this.closed) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const meta = sessionsById.get(entry.name);
      const busy =
        liveIds.has(entry.name) ||
        (!!meta && !meta.archived && (meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting'));
      if (busy) continue;
      if (await this.cleanSessionTemp(entry.name)) cleaned++;
    }
    return cleaned;
  }

  /** Runs one deduplicated sweep across all known project repositories and session temp directories. */
  runSweep(): Promise<OrphanJanitorResult> {
    if (this.inFlight) return this.inFlight;
    const run = this.executeSweep().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async executeSweep(): Promise<OrphanJanitorResult> {
    const t0 = performance.now();
    const pruned: OrphanWorktreeDecision[] = [];
    const kept: OrphanWorktreeDecision[] = [];

    // One per real repository: a linked worktree shares its main checkout's common Git directory.
    const seenRepos = new Set<string>();
    let owners: CanonicalOwners | undefined;
    const rawRoots = new Set<string>();
    for (const root of this.deps.projectRoots()) {
      if (root?.trim()) rawRoots.add(root);
    }
    for (const meta of this.deps.listSessions()) {
      const candidate = meta.cwd;
      if (candidate?.trim()) rawRoots.add(candidate);
    }

    for (const candidate of rawRoots) {
      if (this.closed) break;
      const skipUnreadable = (error: unknown): null => {
        this.deps.log?.('debug', `worktree janitor skipped unreadable root ${candidate}: ${errorMessage(error)}`);
        return null;
      };
      const commonDir = await gitCommonDir(candidate).catch(skipUnreadable);
      if (!commonDir) continue;
      const repoKey = pathKey(commonDir);
      if (seenRepos.has(repoKey)) continue;
      const root = await mainCheckout(commonDir, candidate).catch(skipUnreadable);
      if (!root) continue;
      seenRepos.add(repoKey);
      owners ??= await this.collectOwners();
      const repoResult = await this.pruneOrphansForRepo(root, owners);
      pruned.push(...repoResult.pruned);
      kept.push(...repoResult.kept);
    }

    const cleanedTempDirs = this.closed ? 0 : await this.cleanStaleSessionTemps();
    const durationMs = Math.max(0, Math.round(performance.now() - t0));
    this.deps.diagnostics?.emit({
      level: 'info',
      subsystem: 'worktree',
      event: 'worktree.janitor_sweep',
      durationMs,
      ok: true,
      meta: {
        repos: seenRepos.size,
        pruned: pruned.length,
        kept: kept.length,
        cleanedTempDirs
      }
    });
    return { pruned, kept, cleanedTempDirs };
  }

  /** Collects every folder and branch currently owned by an unarchived session, open bot job, or active lease. */
  async collectOwners(): Promise<CanonicalOwners> {
    const folders = new Set<string>();
    const branches = new Set<string>();
    const addFolder = async (folder: string | undefined) => {
      if (!folder?.trim()) return;
      folders.add(pathKey(folder));
      folders.add(await canonicalCwdKey(folder));
    };

    for (const meta of this.deps.listSessions()) {
      if (meta.archived) continue;
      await addFolder(meta.cwd);
      if (meta.worktreeBranch) branches.add(meta.worktreeBranch);
    }
    for (const leased of this.deps.leasedFolders?.() ?? []) {
      await addFolder(leased);
    }
    if (this.deps.botInUse) {
      const botOwners = await this.deps.botInUse();
      for (const folder of botOwners.folders) await addFolder(folder);
      for (const branch of botOwners.branches) if (branch) branches.add(branch);
    }
    return { folders, branches };
  }

  /**
   * Evaluates and prunes clean, merged, unowned app-managed worktrees under `<root>/.vocs-code/worktrees/`
   * that have aged past `graceMs`. Dirty or unmerged orphans are never deleted and remain for Leftovers.
   * `owners` may be a sweep old: they are collected afresh right before anything is removed.
   */
  private async pruneOrphansForRepo(projectRoot: string, owners: CanonicalOwners): Promise<{ pruned: OrphanWorktreeDecision[]; kept: OrphanWorktreeDecision[] }> {
    const pruned: OrphanWorktreeDecision[] = [];
    const kept: OrphanWorktreeDecision[] = [];
    const root = await gitRoot(projectRoot);
    if (!root) return { pruned, kept };

    const entries = await listWorktrees(root);
    if (!entries || entries.length === 0) return { pruned, kept };

    const managedBase = path.join(root, '.vocs-code', 'worktrees');
    const managedBaseCanonical = await canonicalCwdKey(managedBase);
    const base = await projectBase(root, undefined, false);
    const merged = this.deps.mergedHeads
      ? await this.deps.mergedHeads(root).catch((error: unknown) => {
          this.deps.log?.('debug', `worktree janitor mergedHeads probe skipped for ${root}: ${errorMessage(error)}`);
          return null;
        })
      : null;
    const landed = new LandedChanges(root);
    const now = this.now();

    for (const entry of entries) {
      if (this.closed) break;
      const entryKey = await canonicalCwdKey(entry.path);
      const recordKept = (reason: OrphanWorktreeReason, detail?: string): void => {
        const decision: OrphanWorktreeDecision = {
          root,
          path: entry.path,
          ...(entry.branch ? { branch: entry.branch } : {}),
          head: entry.head,
          action: 'kept',
          reason,
          ...(detail ? { detail } : {})
        };
        kept.push(decision);
        if (reason === 'dirty' || reason === 'unmerged' || reason === 'mid_operation') {
          this.deps.diagnostics?.emit({
            level: 'info',
            subsystem: 'worktree',
            event: 'worktree.orphan_kept',
            ok: true,
            meta: {
              reason,
              path: entry.path,
              ...(entry.branch ? { branch: entry.branch } : {})
            }
          });
        }
      };

      // Only auto-prune app-managed worktrees under `<root>/.vocs-code/worktrees/`.
      if (!isWithin(managedBase, entry.path, { allowRoot: false }) && !isWithin(managedBaseCanonical, entryKey, { allowRoot: false })) {
        recordKept('unmanaged', 'Outside .vocs-code/worktrees');
        continue;
      }

      if (isOwned(owners, entry, entryKey)) {
        recordKept('in_use', 'Owned by an active session, bot job, or lease');
        continue;
      }

      if (entry.locked) {
        recordKept('locked', 'Worktree is locked in Git');
        continue;
      }

      const present = await onDisk(entry.path);
      if (present) {
        const stat = await diskFs.lstat(entry.path).catch((error: unknown) => {
          this.deps.log?.('debug', `worktree janitor could not stat ${entry.path}: ${errorMessage(error)}`);
          return null;
        });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
          recordKept('unreadable', 'Worktree path is not a regular directory');
          continue;
        }
      }

      const usedAt = present
        ? Math.max(await lastUsedAt(entry.path), (await registeredAt(entry.path)) ?? 0)
        : Math.max((await registeredAt(entry.path)) ?? 0, entry.branch ? await branchMovedAt(root, entry.branch) : 0);

      if (usedAt > 0 && now - usedAt < this.graceMs) {
        recordKept('recent', 'Within orphan grace window');
        continue;
      }

      if (present && !(await isHalfRemoved(entry.path))) {
        const state = await checkoutState(entry.path);
        if (!state.changed) {
          recordKept('unreadable', 'Git could not inspect uncommitted files');
          continue;
        }
        if (state.midOperation) {
          recordKept('mid_operation', 'Unfinished merge or rebase; kept for Leftovers');
          continue;
        }
        if (state.changed.length > 0) {
          recordKept('dirty', `${state.changed.length} uncommitted file(s); kept for Leftovers`);
          continue;
        }
      }

      if (!base) {
        recordKept('no_base', 'Could not determine repository base branch');
        continue;
      }

      const mergedByPr = Boolean(entry.branch && merged?.get(entry.branch)?.has(entry.head));
      const mergedInGit = mergedByPr || (await isAncestor(root, entry.head, base.sha)) || (await landed.contains(entry.head, base.sha));
      if (!mergedInGit) {
        recordKept('unmerged', `Has unmerged commits not in ${base.name}; kept for Leftovers`);
        continue;
      }

      // Recheck ownership right before removing so a session created mid-scan is never pruned.
      const freshOwners = await this.collectOwners();
      if (isOwned(freshOwners, entry, entryKey)) {
        recordKept('in_use', 'Claimed before pruning');
        continue;
      }

      try {
        if (present) {
          await removeCheckout(root, entry.path, { head: entry.head });
        } else {
          await git(root, ['worktree', 'prune']);
        }
        if (entry.branch && !PROTECTED_BRANCHES.has(entry.branch) && entry.branch !== base.name && !freshOwners.branches.has(entry.branch)) {
          await deleteBranch(root, entry.branch, entry.head).catch((error: unknown) => {
            this.deps.log?.('debug', `worktree janitor left branch ${entry.branch} intact: ${errorMessage(error)}`);
          });
        }
        pruned.push({
          root,
          path: entry.path,
          ...(entry.branch ? { branch: entry.branch } : {}),
          head: entry.head,
          action: 'pruned',
          reason: 'clean_merged_orphan',
          detail: `Clean orphan merged into ${base.name}`
        });
        this.deps.log?.('info', `worktree janitor pruned clean orphan ${entry.path}${entry.branch ? ` (${entry.branch})` : ''}`);
        this.deps.diagnostics?.emit({
          level: 'info',
          subsystem: 'worktree',
          event: 'worktree.orphan_pruned',
          ok: true,
          meta: {
            path: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
            base: base.name
          }
        });
      } catch (error) {
        const msg = errorMessage(error);
        this.deps.log?.('warn', `worktree janitor could not prune ${entry.path}: ${msg}`);
        recordKept('error', msg);
      }
    }

    return { pruned, kept };
  }
}
