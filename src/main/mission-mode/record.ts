/** Durable Mission mode record types shared between service orchestration and worktree housekeeping. */
import type { BuilderState, MissionMessageKind, MissionPreset, MissionStage, MissionState, MissionToolArgs, ReviewFinding } from '../../shared/mission-mode';
import type { HarnessId } from '../../shared/harness-types';
import type { CheckRunSummary } from '../../shared/assignments';

/** One undelivered host message for a Lead or a Builder. */
export interface InboxEntry {
  id: string;
  kind: MissionMessageKind;
  text: string;
  builderId?: string;
  requestId?: string;
  ts: number;
}

export interface BuilderRecord {
  /** `b<n>`, what the Lead's tools name it by. */
  id: string;
  sessionId: string;
  index: number;
  title: string;
  task: string;
  state: BuilderState;
  harness: HarnessId;
  /** The folder it works in: its own worktree, the Lead's, or the project folder without git. */
  cwd: string;
  /** Where its own changes start (shared Builders; own worktrees diff from the merge base). */
  startSha?: string;
  worktree?: { path: string; branch: string };
  landed?: boolean;
  accepted?: boolean;
  /** Its worktree was removed. */
  cleaned?: boolean;
  failedChecks: number;
  lastReport?: { summary: string; verification: string[]; files?: string[]; uncommitted?: string[]; at: number };
  pendingQuestion?: string;
  /** What it was doing when the app restarted; the Resume message says so. */
  interruptedFrom?: BuilderState;
  startedAt: number;
  endedAt?: number;
}

export interface MissionRecord {
  v: 1;
  id: string;
  leadId: string;
  createdAt: number;
  updatedAt: number;
  state: MissionState;
  projectRoot: string;
  git: boolean;
  baseBranch?: string;
  leadBranch?: string;
  /** The Lead's folder: its worktree, or the project folder without git. */
  leadWorktree: string;
  /** The mission (or the Lead session) owns the worktree and may remove it when the mission ends. */
  leadWorktreeOwned: boolean;
  leadWorktreeCleaned?: boolean;
  startSha?: string;
  uncommittedAtStart?: boolean;
  /** `draft`: opened as a draft (Issue→PR) and not yet marked ready. `mergeSha`: as GitHub reported it. */
  pr?: { url: string; number?: number; lastPushedSha?: string; draft?: boolean; mergeSha?: string };
  /** Issue→PR: the CI wait on the draft PR (stage `ci`). */
  ci?: { since: number; sha: string; errors?: number; timedOut?: boolean };
  /** How the PR ended the mission (state `ended`); older records do not say. */
  prOutcome?: 'merged' | 'closed';
  /** The latest app-run of the repository's checks (docs/ASSIGNMENTS.md). */
  checks?: CheckRunSummary;
  /** Absent: Classic. Fixed when the mission starts. */
  preset?: MissionPreset;
  /** The idempotency key of the `assignments:create` request that started it. */
  assignmentKey?: string;
  /** The ordinary Session that requested a host-owned chat handoff, not the Lead. */
  sourceSessionId?: string;
  /** Issue→PR: where the current candidate is. */
  stage?: MissionStage;
  /** Issue→PR: what was asked, as the Reviewer judges against it. */
  brief?: { text: string; criteria?: string[]; issueUrl?: string };
  /** Issue→PR: the review of the current or last candidate. */
  review?: ReviewState;
  /** Issue→PR: the Lead's finish report, waiting for review and checks before it becomes the PR body. */
  pendingReport?: MissionToolArgs['finish_mission'];
  builders: BuilderRecord[];
  inbox: { lead: InboxEntry[]; builders: Record<string, InboxEntry[]> };
  /** Builders at the failed-check limit: message_builder is refused until the user next writes. */
  checksBlockedUntilUser?: string[];
  /** The last finish report, as the PR body reads. */
  report?: string;
}

export interface ReviewState {
  /** The Reviewer's session, once one was started. */
  sessionId?: string;
  /** Review rounds that asked for changes; at the limit the Lead must ask the user. */
  changesRounds: number;
  /** The review the user has to clear before another is asked for. */
  blockedUntilUser?: boolean;
  /** The candidate commit under (or last under) review. */
  sha?: string;
  /** `abandoned`: the Reviewer ended without a verdict (or its session went away); not a round. */
  status: 'requested' | 'approved' | 'changes' | 'abandoned';
  /** It was reminded once to submit; a second turn without a verdict abandons the request. */
  nudged?: boolean;
  summary?: string;
  findings?: ReviewFinding[];
  requestedAt?: number;
  submittedAt?: number;
}
