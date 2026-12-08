/** Desktop-owner wire contracts; selections and drafts are not execution authority. */
export const BOT_SCHEMA_VERSION = 1;
export const BOT_AUDIT_LIMIT = 10_000;
export const isBotsChannel = (channel: string): boolean => channel.startsWith('bots:');

export interface BotManagedHistory {
  session: import('./session-types').SessionMeta;
  runner: 'scripted';
  items: import('./transcript-types').TranscriptItem[];
  seq: number;
}

export interface BotManagedStopResult { status: 'requested' | 'not_running' | 'cancelled' | 'interrupted' }
export interface BotRevokeGrantRequest { sessionId: string; grantId: string; expectedVersion: number }
export type BotStopReason = 'owner_stop' | 'profile_changed' | 'grant_revoked' | 'preview_disabled';

export interface BotManagedSessionEvent {
  runner: 'scripted';
  envelope: import('./session-types').SessionEventEnvelope;
}

export interface BotOwner {
  id: string;
  defaultHostId: string;
}

export interface BotHost {
  id: string;
  kind: 'local';
}

export interface BotSkillRef {
  name: string;
  revision: string;
}

export interface BotSkillOption extends BotSkillRef {
  description: string;
}

export interface BotProfileInput {
  name: string;
  instructions: string;
  skills: BotSkillRef[];
  harness: string | null;
  model: string | null;
  hostOverrideId: string | null;
}

export interface BotProfileRevision extends BotProfileInput {
  version: number;
  createdAt: number;
  archived: boolean;
}

export interface BotProfile {
  id: string;
  ownerId: string;
  current: BotProfileRevision;
  revisions: BotProfileRevision[];
  preferences: BotPreferences;
}

/** Separate from immutable profile revisions so Forget removes the saved preference text. */
export interface BotPreferences {
  version: number;
  text: string | null;
  updatedAt: number;
}

export interface BotVersionRequest {
  botId: string;
  expectedVersion: number;
}

export interface BotEditRequest extends BotVersionRequest {
  profile: BotProfileInput;
}

/** expectedVersion refers to the preference version on these two memory endpoints. */
export interface BotMemoryEditRequest extends BotVersionRequest {
  text: string;
}

export interface BotChatRequest extends BotVersionRequest {
  text: string;
}

export type BotBillingRoute = 'unknown' | 'subscription' | 'api';

export interface BotRunBinding {
  hostId: string;
  harness: string;
  model: string;
  billingRoute: BotBillingRoute;
  policyVersion: number;
  runner: 'scripted' | 'qualified';
}

export interface BotConversation {
  id: string;
  botId: string;
  botVersion: number;
  ownerId: string;
  sessionId: string;
  mode: 'chat-safe';
  binding: BotRunBinding;
}

export interface BotGrantSelection {
  projectId: string;
  access: 'read' | 'write';
}

export interface BotRepoGrant extends BotGrantSelection {
  id: string;
  ownerId: string;
  jobId: string;
  issuedBy: string;
  workspaceRef: string;
  issuedAt: number;
  revokedAt: number | null;
}

/** Editable owner or proposal text, never a grant, credential, path or origin marker. */
export interface BotJobDraft extends BotVersionRequest {
  brief: string;
  projectId: string | null;
  grants: BotGrantSelection[];
  hostOverrideId: string | null;
}

export interface BotJobStartRequest {
  draft: BotJobDraft;
  actionId: string;
}

export type BotJobState = 'queued' | 'starting' | 'running' | 'awaiting_owner' | 'completed' | 'blocked' | 'failed' | 'cancelled' | 'interrupted';

interface BotJobBase {
  id: string;
  botId: string;
  botVersion: number;
  ownerId: string;
  brief: string;
  grantsVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface BotBoundJob extends BotJobBase {
  projectId: string;
  binding: BotRunBinding;
  grants: BotRepoGrant[];
  workspaceRef: string | null;
  sessionId: string;
  state: BotJobState;
  checkRequired: boolean;
  stopReason?: BotStopReason;
}

/** A durable refusal need not have a resolvable project, runner or session. */
export interface BotUnlaunchedJob extends BotJobBase {
  projectId: string | null;
  binding: null;
  grants: [];
  workspaceRef: null;
  sessionId: null;
  state: 'blocked';
  checkRequired: false;
}

export type BotJob = BotBoundJob | BotUnlaunchedJob;

export interface BotJobReceipt {
  ownerId: string;
  botId: string;
  actionId: string;
  requestDigest: string;
  jobId: string;
  sessionId: string | null;
  createdAt: number;
}

export interface BotSelection {
  hostId: string;
  hostSource: 'job' | 'bot' | 'owner';
  harness: string | null;
  model: string | null;
  billingRoute: BotBillingRoute;
}

export type BotBlockReason = 'archived' | 'brief_required' | 'project_required' | 'selection_required' | 'host_unavailable' | 'runner_unqualified';
export type BotPreflight =
  | { status: 'blocked'; draft: BotJobDraft; selection: BotSelection; reasons: BotBlockReason[] }
  | { status: 'ready'; draft: BotJobDraft; selection: BotSelection; runner: 'scripted' | 'qualified' };

export type BotJobStartResult =
  | ({ status: 'blocked'; preflight: Extract<BotPreflight, { status: 'blocked' }> } & (
    { receipt?: never; job?: never } | { receipt: BotJobReceipt; job: BotUnlaunchedJob }
  ))
  | { status: 'accepted'; receipt: BotJobReceipt; job: BotBoundJob };

export type BotChatResult =
  | { status: 'blocked'; text: string; selection: BotSelection; reasons: BotBlockReason[] }
  | { status: 'accepted'; conversation: BotConversation; state: 'running' | 'cancelled' };

export interface BotRunnerCapability {
  hostId: string;
  harness: string;
  platform: string;
  runtime: string;
  model: string;
  policyVersion: number;
  status: 'scripted' | 'qualified';
  chatSafe: boolean;
  jobs: boolean;
  billingRoute: BotBillingRoute;
  checkedAt: number;
}

export interface BotCapabilityStatus {
  execution: 'blocked' | 'scripted' | 'qualified';
  runners: readonly BotRunnerCapability[];
}

export const BOT_LIFECYCLE_STATES = ['queued', 'starting', 'running', 'awaiting_owner', 'completed', 'blocked', 'failed', 'cancelled', 'interrupted'] as const;
export const BOT_STOP_REASONS = ['owner_stop', 'profile_changed', 'grant_revoked', 'preview_disabled'] as const satisfies readonly BotStopReason[];
export const BOT_AUDIT_KINDS = ['profile_created', 'profile_edited', 'profile_archived', 'memory_edited', 'memory_forgotten', 'chat_blocked', 'job_blocked', 'job_transition', 'stop_outcome', 'grant_revoked', 'job_reconciled', 'check_cleared'] as const;
export const BOT_AUDIT_REASONS = ['archived', 'brief_required', 'project_required', 'selection_required', 'host_unavailable', 'runner_unqualified', ...BOT_LIFECYCLE_STATES, ...BOT_STOP_REASONS, 'stop_confirmed', 'stop_unconfirmed', 'restart'] as const;
export type BotAuditKind = typeof BOT_AUDIT_KINDS[number];

export interface BotAuditEvent {
  sequence: number;
  ownerId: string;
  botId: string;
  jobId: string | null;
  actor: 'owner';
  kind: BotAuditKind;
  at: number;
  policyVersion: number;
  reason: typeof BOT_AUDIT_REASONS[number] | null;
}

export type BotErrorCode = 'preview_off' | 'invalid_request' | 'not_found' | 'version_conflict' | 'archived' | 'skill_unavailable' | 'store_unavailable' | 'unsupported_schema' | 'write_failed' | 'follow_up_failed' | 'action_conflict' | 'session_unavailable' | 'check_required';
export interface BotError {
  code: BotErrorCode;
  message: string;
}
export type BotResult<T> = { ok: true; value: T } | { ok: false; error: BotError };
export interface BotPreviewStatus {
  enabled: boolean;
  error?: BotError;
}

export interface BotSnapshot {
  schemaVersion: typeof BOT_SCHEMA_VERSION;
  owner: BotOwner;
  host: BotHost;
  capabilities: BotCapabilityStatus;
  profiles: BotProfile[];
  conversations: BotConversation[];
  jobs: BotJob[];
  receipts: BotJobReceipt[];
  audit: BotAuditEvent[];
}

export interface BotTemplate {
  id: 'review';
  profile: BotProfileInput;
}

export interface BotCatalog {
  templates: BotTemplate[];
  hosts: BotHost[];
  skills: BotSkillOption[];
  capabilities: BotCapabilityStatus;
}
