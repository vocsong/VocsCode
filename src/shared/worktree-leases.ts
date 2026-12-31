/**
 * Shared canonical `cwd` writer lease types and IPC-safe conflict error codec.
 * Keep this file free of Node/Electron/DOM imports.
 */

export type WorktreeLeaseMode = 'read' | 'write';

export interface WorktreeLeaseConflict {
  holderSessionId: string;
  holderTitle: string;
  cwd: string;
  mode: WorktreeLeaseMode;
}

export interface WorktreeLeaseInfo {
  sessionId: string;
  title: string;
  cwd: string;
  canonicalKey: string;
  mode: WorktreeLeaseMode;
  acquiredAt: number;
  overridden?: boolean;
}

export const WORKTREE_LEASE_CONFLICT_CODE = 'WORKTREE_LEASE_CONFLICT';

const CONFLICT_MESSAGE_RE = /Workspace write conflict: "(.+)" \(([A-Za-z0-9_-]+)\) is already writing in (.+)\.$/;

export function formatWorktreeLeaseConflict(conflict: WorktreeLeaseConflict): string {
  const safeTitle = conflict.holderTitle.replace(/[\r\n]+/g, ' ').trim() || conflict.holderSessionId;
  return `Workspace write conflict: "${safeTitle}" (${conflict.holderSessionId}) is already writing in ${conflict.cwd}.`;
}

/**
 * Thrown when a second active writer tries to enter a `cwd` already held by another session's
 * write lease without an explicit override. Its message stays human-readable and parseable across
 * Electron IPC, which strips custom error properties.
 */
export class WorktreeLeaseConflictError extends Error {
  readonly code = WORKTREE_LEASE_CONFLICT_CODE;
  readonly conflict: WorktreeLeaseConflict;

  constructor(conflict: WorktreeLeaseConflict) {
    super(formatWorktreeLeaseConflict(conflict));
    this.name = 'WorktreeLeaseConflictError';
    this.conflict = conflict;
  }
}

/** Recovers a structured writer lease conflict from an in-process error or an IPC error message. */
export function parseWorktreeLeaseConflict(error: unknown): WorktreeLeaseConflict | null {
  if (error instanceof WorktreeLeaseConflictError) return error.conflict;
  if (error && typeof error === 'object' && 'conflict' in error) {
    const candidate = (error as { conflict?: unknown }).conflict;
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as WorktreeLeaseConflict).holderSessionId === 'string' &&
      typeof (candidate as WorktreeLeaseConflict).holderTitle === 'string' &&
      typeof (candidate as WorktreeLeaseConflict).cwd === 'string' &&
      ((candidate as WorktreeLeaseConflict).mode === 'read' || (candidate as WorktreeLeaseConflict).mode === 'write')
    ) {
      return candidate as WorktreeLeaseConflict;
    }
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const match = CONFLICT_MESSAGE_RE.exec(message.trim());
  if (!match) return null;
  const [, holderTitle, holderSessionId, cwd] = match;
  if (!holderTitle || !holderSessionId || !cwd) return null;
  return { holderSessionId, holderTitle, cwd, mode: 'write' };
}
