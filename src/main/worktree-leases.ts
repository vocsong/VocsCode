/**
 * Canonical `cwd` writer lease coordinator.
 *
 * Leases are keyed on the canonical normalized realpath (`pathKey(realpath(cwd))`) so symlinks,
 * junctions, Windows 8.3 short paths, and casing differences all map to the same checkout.
 * Multiple `'read'` leases (Plan / read-only inspection) coexist freely; a second active `'write'`
 * lease on an already-leased `cwd` returns a structured conflict unless explicitly overridden.
 */
import path from 'node:path';
import type { WorktreeLeaseConflict, WorktreeLeaseInfo, WorktreeLeaseMode } from '../shared/worktree-leases';
import type { DiagnosticsLogger } from './diagnostics';
import type { Logger } from './log';
import { disk, diskFs } from './util/disk-fs';
import { pathKey } from './util/paths';

export interface WorktreeLeaseAcquireRequest {
  sessionId: string;
  title: string;
  cwd: string;
  mode: WorktreeLeaseMode;
  override?: boolean;
  /** Optional shared owner group (e.g. sessions belonging to the same BotJob). */
  ownerGroup?: string;
}

export type WorktreeLeaseAcquireResult =
  | { ok: true; lease: WorktreeLeaseInfo; overridden?: boolean }
  | { ok: false; conflict: WorktreeLeaseConflict };

export interface WorktreeLeaseManagerOptions {
  diagnostics?: DiagnosticsLogger;
  log?: Logger;
  now?: () => number;
}

/**
 * Resolves `cwd` to a canonical map key: symlinks, junctions, and Windows 8.3 short names are
 * resolved via `disk.realpath.native` (without Electron `.asar` handles), then normalized with
 * `pathKey` so case differences on Windows fold to one checkout.
 */
export async function canonicalCwdKey(cwd: string): Promise<string> {
  const resolved = path.resolve(cwd);
  const real = await new Promise<string>((resolve) => {
    disk.realpath.native(resolved, (error, out) => {
      if (!error && out) {
        resolve(out);
        return;
      }
      void diskFs.realpath(resolved).then(resolve, () => resolve(resolved));
    });
  });
  return pathKey(real);
}

/**
 * Synchronous counterpart to `canonicalCwdKey` for turn-admission hot paths that must stay
 * synchronous before adapter dispatch (preserving fake-timer tests and zero-tick status transitions).
 */
export function canonicalCwdKeySync(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return pathKey(disk.realpathSync.native(resolved));
  } catch {
    return pathKey(resolved);
  }
}

export class WorktreeLeaseManager {
  /** canonicalKey -> (sessionId -> lease) */
  private readonly byKey = new Map<string, Map<string, WorktreeLeaseInfo & { ownerGroup?: string }>>();
  /** sessionId -> canonicalKey (a session occupies one cwd at a time) */
  private readonly bySession = new Map<string, string>();
  private readonly diagnostics?: DiagnosticsLogger;
  private readonly log?: Logger;
  private readonly now: () => number;

  constructor(options: WorktreeLeaseManagerOptions = {}) {
    this.diagnostics = options.diagnostics;
    this.log = options.log;
    this.now = options.now ?? Date.now;
  }

  /**
   * Acquires or updates a lease for `sessionId` on `cwd`.
   * - Multiple `'read'` leases coexist with each other and with an active writer.
   * - A `'write'` lease conflicts with another session's active `'write'` lease unless `override` is true.
   * - Re-acquiring for the same `sessionId` on the same canonical `cwd` updates in place without self-conflict.
   */
  async acquire(req: WorktreeLeaseAcquireRequest): Promise<WorktreeLeaseAcquireResult> {
    const canonicalKey = await canonicalCwdKey(req.cwd);
    return this.acquireWithKey(req, canonicalKey);
  }

  /** Synchronous acquire using `canonicalCwdKeySync`, for callers that must not introduce an async tick before dispatch. */
  acquireSync(req: WorktreeLeaseAcquireRequest): WorktreeLeaseAcquireResult {
    return this.acquireWithKey(req, canonicalCwdKeySync(req.cwd));
  }

  private acquireWithKey(req: WorktreeLeaseAcquireRequest, canonicalKey: string): WorktreeLeaseAcquireResult {
    const previousKey = this.bySession.get(req.sessionId);
    if (previousKey && previousKey !== canonicalKey) {
      this.release(req.sessionId, 'cwd_changed');
    }

    const bucket = this.byKey.get(canonicalKey);
    const existingWriter = req.mode === 'write' ? this.findOtherWriter(bucket, req.sessionId, req.ownerGroup) : undefined;
    if (existingWriter && !req.override) {
      const conflict: WorktreeLeaseConflict = {
        holderSessionId: existingWriter.sessionId,
        holderTitle: existingWriter.title,
        cwd: existingWriter.cwd,
        mode: existingWriter.mode
      };
      this.diagnostics?.emit({
        level: 'warn',
        subsystem: 'worktree',
        event: 'lease.conflict',
        sessionId: req.sessionId,
        ok: false,
        meta: {
          cwd: canonicalKey,
          requestedMode: req.mode,
          holderSessionId: existingWriter.sessionId,
          holderMode: existingWriter.mode
        }
      });
      this.log?.('warn', `[${req.sessionId}] cwd write lease conflict on ${canonicalKey}: held by ${existingWriter.sessionId}`);
      return { ok: false, conflict };
    }

    const overridden = Boolean(existingWriter && req.override);
    const prev = bucket?.get(req.sessionId);
    const lease: WorktreeLeaseInfo & { ownerGroup?: string } = {
      sessionId: req.sessionId,
      title: req.title,
      cwd: path.resolve(req.cwd),
      canonicalKey,
      mode: req.mode,
      acquiredAt: prev?.acquiredAt ?? this.now(),
      ...(overridden || prev?.overridden ? { overridden: true } : {}),
      ...(req.ownerGroup ? { ownerGroup: req.ownerGroup } : {})
    };
    const nextBucket = bucket ?? new Map<string, WorktreeLeaseInfo & { ownerGroup?: string }>();
    nextBucket.set(req.sessionId, lease);
    if (!bucket) this.byKey.set(canonicalKey, nextBucket);
    this.bySession.set(req.sessionId, canonicalKey);

    if (overridden && existingWriter) {
      this.diagnostics?.emit({
        level: 'warn',
        subsystem: 'worktree',
        event: 'lease.override',
        sessionId: req.sessionId,
        ok: true,
        meta: {
          cwd: canonicalKey,
          mode: req.mode,
          holderSessionId: existingWriter.sessionId,
          holderMode: existingWriter.mode,
          holders: nextBucket.size
        }
      });
      this.log?.('warn', `[${req.sessionId}] cwd write lease overridden on ${canonicalKey} (also held by ${existingWriter.sessionId})`);
    }

    this.diagnostics?.emit({
      level: 'info',
      subsystem: 'worktree',
      event: 'lease.acquire',
      sessionId: req.sessionId,
      ok: true,
      meta: {
        cwd: canonicalKey,
        mode: req.mode,
        holders: nextBucket.size,
        overridden
      }
    });

    return { ok: true, lease, ...(overridden ? { overridden: true } : {}) };
  }

  /**
   * Read-only conflict check without acquiring a lease (used when `checkoutBranch` resolves to an
   * existing worktree before creating a session).
   */
  async checkConflict(cwd: string, sessionId: string, mode: WorktreeLeaseMode, ownerGroup?: string): Promise<WorktreeLeaseConflict | null> {
    if (mode === 'read') return null;
    const canonicalKey = await canonicalCwdKey(cwd);
    const holder = this.findOtherWriter(this.byKey.get(canonicalKey), sessionId, ownerGroup);
    if (!holder) return null;
    return {
      holderSessionId: holder.sessionId,
      holderTitle: holder.title,
      cwd: holder.cwd,
      mode: holder.mode
    };
  }

  /** Records a diagnostic event when a caller explicitly confirms or rejects a preflight conflict (e.g. `checkoutBranch`). */
  recordPreflight(kind: 'conflict' | 'override', sessionId: string, conflict: WorktreeLeaseConflict, canonicalKey: string): void {
    this.diagnostics?.emit({
      level: 'warn',
      subsystem: 'worktree',
      event: kind === 'conflict' ? 'lease.conflict' : 'lease.override',
      sessionId,
      ok: kind === 'override',
      meta: {
        cwd: canonicalKey,
        requestedMode: 'write',
        holderSessionId: conflict.holderSessionId,
        holderMode: conflict.mode
      }
    });
  }

  /** Downgrades an active `'write'` lease to `'read'` (e.g. when switching a session to Plan mode). */
  downgradeToRead(sessionId: string): boolean {
    const key = this.bySession.get(sessionId);
    if (!key) return false;
    const lease = this.byKey.get(key)?.get(sessionId);
    if (!lease || lease.mode === 'read') return false;
    lease.mode = 'read';
    this.diagnostics?.emit({
      level: 'info',
      subsystem: 'worktree',
      event: 'lease.acquire',
      sessionId,
      ok: true,
      meta: { cwd: key, mode: 'read', downgraded: true, holders: this.byKey.get(key)?.size ?? 1 }
    });
    return true;
  }

  /** Releases any lease held by `sessionId`. Returns the released lease, or undefined if none was held. */
  release(sessionId: string, reason?: string): WorktreeLeaseInfo | undefined {
    const key = this.bySession.get(sessionId);
    if (!key) return undefined;
    this.bySession.delete(sessionId);
    const bucket = this.byKey.get(key);
    const lease = bucket?.get(sessionId);
    if (bucket) {
      bucket.delete(sessionId);
      if (bucket.size === 0) this.byKey.delete(key);
    }
    if (lease) {
      this.diagnostics?.emit({
        level: 'info',
        subsystem: 'worktree',
        event: 'lease.release',
        sessionId,
        ok: true,
        meta: {
          cwd: key,
          mode: lease.mode,
          remainingHolders: bucket?.size ?? 0,
          ...(reason ? { reason } : {})
        }
      });
    }
    return lease;
  }

  hasLease(sessionId: string): boolean {
    return this.bySession.has(sessionId);
  }

  /** Synchronous snapshot of all active leases. */
  snapshot(): WorktreeLeaseInfo[] {
    const out: WorktreeLeaseInfo[] = [];
    for (const bucket of this.byKey.values()) {
      for (const { ownerGroup: _ownerGroup, ...lease } of bucket.values()) out.push({ ...lease });
    }
    return out;
  }

  /** Lists active leases globally, or filtered to the canonical `cwd`. */
  async list(cwd?: string): Promise<WorktreeLeaseInfo[]> {
    if (!cwd) return this.snapshot();
    const key = await canonicalCwdKey(cwd);
    const bucket = this.byKey.get(key);
    return bucket ? [...bucket.values()].map(({ ownerGroup: _ownerGroup, ...lease }) => ({ ...lease })) : [];
  }

  /** Canonical directories currently leased by any active session (for orphan protection). */
  leasedFolders(): string[] {
    return this.snapshot().map((lease) => lease.cwd);
  }

  private findOtherWriter(
    bucket: Map<string, WorktreeLeaseInfo & { ownerGroup?: string }> | undefined,
    sessionId: string,
    ownerGroup?: string
  ): WorktreeLeaseInfo | undefined {
    if (!bucket) return undefined;
    for (const lease of bucket.values()) {
      if (lease.sessionId === sessionId) continue;
      if (ownerGroup && lease.ownerGroup === ownerGroup) continue;
      if (lease.mode === 'write') return lease;
    }
    return undefined;
  }
}
