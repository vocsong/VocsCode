/**
 * Vocs Bots domain types: profiles, conversations, jobs, and grants.
 * Keep this file free of Node/Electron/DOM imports.
 *
 * A bot is a durable, private profile you talk to. It can discuss a plan or dispatch work,
 * but it is not a continuously running process, a provider account, or a Git checkout.
 * A job is one bounded request with its own execution session.
 */
import type { HarnessId, ModelRef, PermissionMode } from './harness-types';

/** Unique identifier for a bot profile. */
export type BotId = string;

/** Unique identifier for a bot conversation. */
export type BotConversationId = string;

/** Unique identifier for a bot job. */
export type BotJobId = string;

/** Access level for a repository grant. */
export type RepoAccessLevel = 'read' | 'write';

/** Job lifecycle states. */
export type BotJobState =
  | 'draft'
  | 'preflight'
  | 'queued'
  | 'starting'
  | 'running'
  | 'awaiting'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/**
 * A versioned personal bot profile.
 * Never contains secrets, raw transcripts, or provider credentials.
 */
export interface BotProfile {
  /** Stable unique identifier for this bot profile. */
  id: BotId;
  /** Version number incremented on each edit. Jobs snapshot this version. */
  version: number;
  /** Display name shown in the UI (e.g., "Review Bot"). */
  name: string;
  /** Role description and instructions for the bot's behavior. */
  role: string;
  /** Selected skills by name and version. */
  skills: { name: string; version: string }[];
  /** Reference to the bot's personal preferences (stored separately). */
  preferencesRef?: string;
  /** Default harness for new jobs and conversations. */
  defaultHarness: HarnessId;
  /** Default model for new jobs and conversations. */
  defaultModel?: ModelRef;
  /** Optional host override for execution. */
  hostOverride?: string;
  /** Epoch ms when the profile was created. */
  createdAt: number;
  /** Epoch ms of the last profile edit. */
  updatedAt: number;
  /** Whether the bot is archived (no new jobs, history preserved). */
  archived?: boolean;
  /** Epoch ms when archived. */
  archivedAt?: number;
}

/**
 * A conversation with a bot. Chat-only: no workspace reads/writes, shell, extensions,
 * or external tools beyond provider inference and the constrained job proposal interface.
 */
export interface BotConversation {
  /** Unique identifier for this conversation. */
  id: BotConversationId;
  /** The bot this conversation belongs to. */
  botId: BotId;
  /** Bot profile version at conversation start. */
  botVersion: number;
  /** Reference to the underlying session for transcript storage. */
  sessionRef: string;
  /** Chat-safe mode is always true for bot conversations. */
  chatSafe: true;
  /** Harness snapshot at conversation start. */
  harness: HarnessId;
  /** Model snapshot at conversation start. */
  model?: ModelRef;
  /** Epoch ms when the conversation was created. */
  createdAt: number;
  /** Epoch ms of the last message. */
  updatedAt: number;
}

/**
 * A repository grant for a job: explicit permission to access a repository.
 * Tokens and paths are never accepted as authority from model text.
 */
export interface RepoGrant {
  /** Unique identifier for this grant. */
  id: string;
  /** Job this grant belongs to. */
  jobId: BotJobId;
  /** Registered project ID (the project root path or repository identifier). */
  projectId: string;
  /** Canonical workspace reference (the worktree or checkout path). */
  workspaceRef: string;
  /** Access level: read or write. */
  access: RepoAccessLevel;
  /** Who issued the grant (owner ID or system). */
  issuer: string;
  /** Epoch ms when granted. */
  grantedAt: number;
  /** Epoch ms when revoked, if revoked. */
  revokedAt?: number;
  /** Version number for grant changes. */
  version: number;
}

/**
 * A bot job: one bounded work request with its own execution session.
 * Immutably bound to a specific host, adapter, model, and permission envelope.
 */
export interface BotJob {
  /** Unique identifier for this job. */
  id: BotJobId;
  /** The bot that owns this job. */
  botId: BotId;
  /** Bot profile version when the job was created. */
  botVersion: number;
  /** Source message or operation ID that triggered the job. */
  sourceOperationId?: string;
  /** Brief description of the job request. */
  brief: string;
  /** Project ID this job operates on (the primary repository). */
  projectId: string;
  /** Immutable harness binding for the run. */
  harness: HarnessId;
  /** Immutable model binding for the run. */
  model?: ModelRef;
  /** Permission mode for the run. */
  permissionMode: PermissionMode;
  /** Reference to the execution session. */
  sessionRef: string;
  /** Reference to the workspace (worktree path). */
  workspaceRef: string;
  /** Repository grants for this job. */
  grants: RepoGrant[];
  /** Current job state. */
  state: BotJobState;
  /** Additional state detail or error message. */
  stateDetail?: string;
  /** Number of execution attempts. */
  attempts: number;
  /** Epoch ms when the job was created. */
  createdAt: number;
  /** Epoch ms of the last state change. */
  updatedAt: number;
  /** Epoch ms when the job completed (success, failure, or cancellation). */
  completedAt?: number;
  /** Job outcome for completed jobs. */
  outcome?: 'success' | 'blocked' | 'failed' | 'cancelled' | 'interrupted';
}

/**
 * Runner capability record: what the host can run and its isolation status.
 * Agent's self-report is not sufficient; capabilities are verified by S0 probes.
 */
export interface RunnerCapability {
  /** Host identifier. */
  hostId: string;
  /** Adapter, OS, and runtime combination. */
  adapter: HarnessId;
  os: 'linux' | 'windows' | 'darwin';
  runtime: string;
  /** Isolation policy version and probe status. */
  isolationPolicyVersion: string;
  probeStatus: 'pass' | 'fail' | 'unknown';
  probeTimestamp?: number;
  /** Allowed tool features in this configuration. */
  allowedTools?: string[];
  /** Authentication route status. */
  authRouteStatus: 'confirmed' | 'unknown';
}

/**
 * Evidence event for local audit. Keep raw chat, credentials, and full shell output
 * out of control audit by default.
 */
export interface EvidenceEvent {
  /** Local, ordered event ID. */
  id: string;
  /** Job this event belongs to. */
  jobId: BotJobId;
  /** Actor that triggered the event. */
  actor: 'owner' | 'bot' | 'system';
  /** Event kind. */
  kind:
    | 'job.created'
    | 'job.preflight'
    | 'job.started'
    | 'job.completed'
    | 'job.failed'
    | 'job.cancelled'
    | 'grant.issued'
    | 'grant.revoked'
    | 'scope.changed';
  /** Epoch ms when the event occurred. */
  timestamp: number;
  /** Policy revision at the time of the event. */
  policyRevision?: number;
  /** Structured outcome or reason. */
  outcome?: string;
  reason?: string;
}

/**
 * Template for creating a new bot profile (e.g., Review Bot template).
 */
export interface BotTemplate {
  /** Template identifier. */
  id: string;
  /** Display name. */
  name: string;
  /** Template description. */
  description: string;
  /** Pre-filled role text. */
  role: string;
  /** Suggested harness. */
  suggestedHarness: HarnessId;
  /** Suggested skills. */
  suggestedSkills?: string[];
}

/**
 * A job proposal: a draft job request awaiting owner confirmation.
 * Text returned by a model is not authorization; proposals require explicit owner action.
 */
export interface JobProposal {
  /** Unique identifier for this proposal. */
  id: string;
  /** The bot proposing the job. */
  botId: BotId;
  /** Bot profile version at proposal time. */
  botVersion: number;
  /** The conversation this proposal came from. */
  conversationId: BotConversationId;
  /** Brief description of the proposed work. */
  brief: string;
  /** Project ID the job would operate on. */
  projectId: string;
  /** Requested repository grants. */
  requestedGrants: Array<{
    projectId: string;
    access: RepoAccessLevel;
    reason: string;
  }>;
  /** Requested harness (defaults to bot's default). */
  harness?: HarnessId;
  /** Requested model (defaults to bot's default). */
  model?: ModelRef;
  /** What's unresolved and needs owner input. */
  unresolvedItems?: string[];
  /** Proposal status. */
  status: 'pending' | 'confirmed' | 'rejected' | 'expired';
  /** Epoch ms when proposed. */
  proposedAt: number;
  /** Epoch ms when status changed from pending. */
  resolvedAt?: number;
  /** Job ID if confirmed and created. */
  jobId?: BotJobId;
}

/**
 * Result of validating a job proposal before it can be confirmed.
 */
export interface JobProposalValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/** Built-in Review Bot template. */
export const REVIEW_BOT_TEMPLATE: BotTemplate = {
  id: 'review-bot',
  name: 'Review Bot',
  description: 'A bot for code review workflows. Reviews changes, suggests improvements, and helps maintain code quality.',
  role: `You are a code review assistant. Your job is to:
- Review code changes for correctness, style, and best practices
- Suggest improvements and identify potential issues
- Help maintain consistent code quality across the project
- Explain the reasoning behind your suggestions

When proposing a job:
- Always request read-only access unless write access is explicitly needed
- Focus on one repository at a time unless cross-repo analysis is required
- Be specific about what you need to review`,
  suggestedHarness: 'claude',
  suggestedSkills: []
};
