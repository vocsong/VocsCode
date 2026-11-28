/**
 * Assignments: the durable unit of work Mission Control lists (docs/ASSIGNMENTS.md). An Assignment
 * holds what was asked, where, which preset carries it out, and how it ended; the missions that do
 * the work are its runs. Every mission has an Assignment: the Mission switch, `/mission` and New
 * Session with Mission on create one on the Classic preset.
 *
 * Shared by main and renderer. Keep this file free of Node/Electron/DOM imports.
 */

/** Where an Assignment stands. Classic follows its mission's state one to one. */
export type AssignmentStatus =
  | 'running'
  /** Waiting on the owner: a question, an approval only they may answer, or a failed-check limit. */
  | 'needs_you'
  /** The app closed mid-run; nothing continues until the owner clicks Resume on the Lead. */
  | 'interrupted'
  /** The PR is open for the owner to review and merge; a follow-up message resumes work. */
  | 'pr_open'
  /** Finished on a local branch (no remote, no `gh`, or a folder without git). A follow-up resumes it. */
  | 'done_local'
  | 'merged'
  /** The PR was closed without merging. */
  | 'closed'
  /** Stopped by the owner, or its Lead session was deleted. */
  | 'stopped';

/** Mission Control's groups: what needs the owner, what is moving, and what is finished. */
export type AssignmentQueue = 'needs_you' | 'running' | 'done';

export function assignmentQueue(status: AssignmentStatus): AssignmentQueue {
  switch (status) {
    case 'running':
      return 'running';
    case 'needs_you':
    case 'interrupted':
    case 'pr_open':
      return 'needs_you';
    default:
      return 'done';
  }
}

/** Statuses no run continues from: the Assignment's current run has ended for good. */
export const ASSIGNMENT_FINAL: ReadonlySet<AssignmentStatus> = new Set<AssignmentStatus>(['merged', 'closed', 'stopped']);

/** How the Assignment came to exist. `backfill`: its mission started before Assignments existed. */
export type AssignmentSource = { kind: 'mission' } | { kind: 'backfill' };

/** Built-in presets are versioned; an Assignment keeps the version it started on. */
export interface AssignmentPresetRef {
  id: 'classic';
  version: number;
}

export const CLASSIC_PRESET: AssignmentPresetRef = { id: 'classic', version: 1 };

/** One mission that worked on the Assignment. */
export interface AssignmentRun {
  missionId: string;
  leadId: string;
  startedAt: number;
  endedAt?: number;
  /** Its Lead session (and the mission record in it) was deleted; there is nothing left to open. */
  leadDeleted?: true;
}

/** A check's result, in the verification-record vocabulary (docs/VERIFICATION-RECORDS.md). */
export type CheckStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT RUN';

export interface CheckResult {
  /** The check's id in the repository policy. */
  id: string;
  required: boolean;
  status: CheckStatus;
  durationMs?: number;
  exitCode?: number | null;
  /** Why it did not pass or run: a timeout, a dirty tree, a changed worktree. */
  reason?: string;
}

/**
 * One app-run of the repository's checks on one candidate commit. `pass` needs every required
 * check to PASS on exactly `sha`, with the policy `policyDigest` names.
 */
export interface CheckRunSummary {
  runId: string;
  sha: string;
  /** SHA-256 of the policy file the run used. */
  policyDigest: string;
  startedAt: number;
  finishedAt: number;
  outcome: 'pass' | 'fail' | 'blocked';
  results: CheckResult[];
}

export interface AssignmentView {
  id: string;
  /** State version: +1 on every saved change, so a stale view can be told from a current one. */
  rev: number;
  title: string;
  /** The request as the owner wrote it; absent for backfilled missions. */
  brief?: string;
  source: AssignmentSource;
  preset: AssignmentPresetRef;
  status: AssignmentStatus;
  queue: AssignmentQueue;
  projectRoot: string;
  baseBranch?: string;
  /** The current run's branch (`mission/<slug>`). */
  branch?: string;
  pr?: { url: string; outcome?: 'merged' | 'closed' };
  /** The latest app-run of the repository's checks. */
  checks?: CheckRunSummary;
  runs: AssignmentRun[];
  createdAt: number;
  updatedAt: number;
}

/** Who caused an audited change, as far as the app can tell. `app`: observed from the mission engine. */
export type AssignmentActor = { kind: 'owner' } | { kind: 'app' } | { kind: 'github' };

/**
 * `run.removed`: the run's Lead session was deleted, taking its mission record with it.
 * `checks.recorded`: the app finished a run of the repository's checks (`sha`, `outcome`).
 */
export type AssignmentEventType = 'assignment.created' | 'assignment.status' | 'run.started' | 'run.removed' | 'pr.linked' | 'checks.recorded';

/**
 * One line of the append-only audit log. Ids, states and links only: never the brief, prompts,
 * transcripts, diffs or command output.
 */
export interface AssignmentEvent {
  v: 1;
  id: string;
  at: number;
  type: AssignmentEventType;
  assignmentId: string;
  /** The Assignment's `rev` after this change; a skipped number is a visible gap in the log. */
  rev: number;
  actor: AssignmentActor;
  from?: AssignmentStatus;
  to?: AssignmentStatus;
  missionId?: string;
  prUrl?: string;
  /** The candidate commit a check run was bound to. */
  sha?: string;
  outcome?: CheckRunSummary['outcome'];
  /** A short code, e.g. `lead_deleted`. */
  reason?: string;
}

/** `assignments:get`: the Assignment and its audit trail, oldest first. */
export interface AssignmentDetail {
  assignment: AssignmentView;
  events: AssignmentEvent[];
}
