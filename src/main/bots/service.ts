import { createHash, randomUUID } from 'node:crypto';
import {
  BOT_SCHEMA_VERSION, type BotBlockReason, type BotCatalog, type BotChatRequest, type BotChatResult,
  type BotEditRequest, type BotJobDraft, type BotJobReceipt, type BotJobStartRequest, type BotJobStartResult, type BotUnlaunchedJob,
  type BotConversation, type BotRunBinding, type BotBoundJob, type BotMemoryEditRequest, type BotPreferences, type BotPreflight, type BotPreviewStatus,
  type BotProfile, type BotProfileInput, type BotRevokeGrantRequest, type BotSelection, type BotSnapshot, type BotTemplate, type BotVersionRequest
} from '../../shared/bots';
import { HARNESSES } from '../../shared/harness-meta';
import type { ManagedSessionProvenance } from '../../shared/session-types';
import { newManagedSessionId } from '../managed-session';
import type { SessionManager } from '../session-manager';
import type { ScriptedBotInput, ScriptedBotRunner, PublishScriptedEvent } from './scripted-seam';
import type { SharedSkillsStore } from '../shared-skills';
import type { Logger } from '../log';
import { productionBotCapabilities } from './runners';
import { appendBotAudit, BotFault, type BotState, type BotStore } from './store';
import { BotLifecycle, committedFollowUpFailed } from './lifecycle';

type StoredProfile = BotState['profiles'][number];
type BlockedPreflight = Extract<BotPreflight, { status: 'blocked' }>;
// A durable conversation can be visible to another registry before its session is admitted.
const admittingChats = new Map<string, AbortController>();
function current(profile: StoredProfile) {
  const revision = profile.revisions.at(-1);
  if (!revision) throw new BotFault('store_unavailable');
  return revision;
}
const view = (profile: StoredProfile): BotProfile => ({ ...profile, current: current(profile) });

function enabled(state: BotState | null): BotState {
  if (!state?.previewEnabled) throw new BotFault('preview_off');
  return state;
}

function find(state: BotState, botId: string): StoredProfile {
  const profile = state.profiles.find((p) => p.id === botId && p.ownerId === state.owner.id);
  if (!profile) throw new BotFault('not_found');
  return profile;
}

function matchingRevision(profile: StoredProfile, expectedVersion: number) {
  const revision = current(profile);
  if (revision.version !== expectedVersion) throw new BotFault('version_conflict');
  return revision;
}

function reviewTemplate(): BotTemplate {
  return {
    id: 'review',
    profile: {
      name: 'Review Bot', instructions: 'Review the proposed changes for correctness and regressions. Cite evidence and make uncertainty explicit.',
      skills: [], harness: null, model: null, hostOverrideId: null
    }
  };
}

function selections(state: BotState, request: BotVersionRequest, hostOverrideId: string | null, historical = false) {
  const profile = find(state, request.botId);
  const revision = historical ? profile.revisions[request.expectedVersion - 1] : matchingRevision(profile, request.expectedVersion);
  if (!revision) throw new BotFault('store_unavailable');
  const selection: BotSelection = {
    hostId: hostOverrideId ?? revision.hostOverrideId ?? state.owner.defaultHostId,
    hostSource: hostOverrideId !== null ? 'job' : revision.hostOverrideId !== null ? 'bot' : 'owner',
    harness: revision.harness, model: revision.model, billingRoute: 'unknown'
  };
  const reasons: BotBlockReason[] = revision.archived ? ['archived'] : [];
  return { selection, reasons };
}

function blockExecution(state: BotState, selection: BotSelection, reasons: BotBlockReason[]): void {
  if (!selection.harness || !selection.model) reasons.push('selection_required');
  if (selection.hostId !== state.host.id) reasons.push('host_unavailable');
  reasons.push('runner_unqualified');
}

function blockedPreflight(state: BotState, draft: BotJobDraft, historical = false): BlockedPreflight {
  const { selection, reasons } = selections(state, draft, draft.hostOverrideId, historical);
  if (!/[^\s\p{Cf}]/u.test(draft.brief)) reasons.push('brief_required');
  if (!draft.projectId) reasons.push('project_required');
  blockExecution(state, selection, reasons);
  return { status: 'blocked', draft, selection, reasons };
}

function requestDigest({ botId, expectedVersion, brief, projectId, grants, hostOverrideId }: BotJobDraft): string {
  const scope = [...grants].sort((a, b) => a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0)
    .map(({ projectId, access }) => [projectId, access]);
  return createHash('sha256').update(JSON.stringify([botId, expectedVersion, brief, projectId, scope, hostOverrideId])).digest('hex');
}

export class BotService {
  private readonly lifecycle: BotLifecycle;
  constructor(
    private readonly store: BotStore, private readonly skills: Pick<SharedSkillsStore, 'list'> & Partial<Pick<SharedSkillsStore, 'resolve'>>,
    private readonly sessions?: Pick<SessionManager, 'admitManagedRun' | 'managedHistory' | 'requestManagedStop'>,
    private readonly scripted?: ScriptedBotRunner,
    private readonly publish?: PublishScriptedEvent,
    private readonly log?: Logger
  ) { this.lifecycle = new BotLifecycle(store, log); }

  ready() { return this.lifecycle.ready(); }

  private binding(selection: BotSelection): BotRunBinding | undefined {
    if (!this.scripted || !this.sessions || !HARNESSES.some(({ id }) => id === selection.harness) || !selection.harness || !selection.model) return undefined;
    return { hostId: selection.hostId, harness: selection.harness, model: selection.model, billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' };
  }

  private origin(run: BotBoundJob | BotConversation): ManagedSessionProvenance {
    if (run.binding.runner !== 'scripted') throw new BotFault('not_found');
    const base = { version: 1, botId: run.botId, runner: 'scripted' } as const;
    return 'mode' in run ? { ...base, conversationId: run.id } : { ...base, jobId: run.id };
  }

  private async context(run: BotBoundJob | BotConversation) {
    const profile = find(enabled(await this.store.read()), run.botId);
    const revision = profile.revisions[run.botVersion - 1];
    if (!revision) throw new BotFault('store_unavailable');
    try {
      const skills = await Promise.all(revision.skills.map(async (pin) => {
        const resolved = await this.skills.resolve?.(pin.name);
        if (!resolved || resolved.receipt.revision !== pin.revision) throw new BotFault('skill_unavailable');
        return { ...pin, content: resolved.content };
      }));
      return { instructions: revision.instructions, preferences: profile.preferences.text, skills };
    } catch { throw new BotFault('skill_unavailable'); }
  }

  private readProject(job: BotBoundJob, signal: AbortSignal, projectId: string) {
    return this.store.inspect((state) => {
      if (!state?.previewEnabled || signal.aborted) return undefined;
      const saved = this.lifecycle.job(state, job.sessionId);
      if (saved.state !== 'running' || saved.stopReason || saved.grantsVersion !== job.grantsVersion ||
          (saved.projectId !== projectId && !saved.grants.some((grant) => grant.projectId === projectId && grant.revokedAt === null))) return undefined;
      return this.scripted?.projects?.get(projectId);
    });
  }

  private async admit(run: BotBoundJob | BotConversation, text: string, controller: AbortController, settled?: (aborted: boolean) => void) {
    const harness = HARNESSES.find(({ id }) => id === run.binding.harness)?.id;
    const runner = this.scripted;
    if (!harness || !runner || !this.sessions) throw new BotFault('store_unavailable');
    const context = await this.context(run);
    try {
      return await this.sessions.admitManagedRun(run.sessionId, this.origin(run), harness, run.binding.model, text,
        async (emit, signal) => {
          const input: ScriptedBotInput = 'mode' in run ? { kind: 'conversation', text, context } : {
            kind: 'job', text, context,
            readProject: (projectId) => this.readProject(run, signal, projectId),
            setAwaitingOwner: (waiting) => this.lifecycle.awaiting(run, waiting)
          };
          try {
            if (!signal.aborted) await runner.run(input, emit, signal);
          } finally { settled?.(signal.aborted); }
        },
        (envelope) => this.publish?.({ runner: 'scripted', envelope }), controller);
    } catch {
      throw new BotFault('session_unavailable');
    }
  }

  private async ownerRun(sessionId: string) {
    const state = enabled(await this.store.read());
    const run = [...state.conversations, ...state.jobs].find((run) => run.ownerId === state.owner.id && run.sessionId === sessionId);
    if (!run?.binding) throw new BotFault('not_found');
    return this.origin(run);
  }

  async history(sessionId: string) {
    const origin = await this.ownerRun(sessionId);
    const history = await this.sessions?.managedHistory(sessionId, origin);
    if (!history) throw new BotFault('not_found');
    return history;
  }

  async stop(sessionId: string) {
    const origin = await this.ownerRun(sessionId);
    if (origin.jobId) return { status: await this.lifecycle.stop(sessionId) };
    const admitting = admittingChats.get(sessionId);
    if (admitting) {
      admitting.abort();
      return { status: 'requested' as const };
    }
    const status = this.sessions?.requestManagedStop(sessionId, origin);
    if (!status) throw new BotFault('not_found');
    return { status };
  }

  clearCheck(sessionId: string) { return this.lifecycle.clear(sessionId); }

  async revokeGrant({ sessionId, grantId, expectedVersion }: BotRevokeGrantRequest) {
    const { affected } = await this.store.transact((state) => {
      const job = this.lifecycle.job(enabled(state), sessionId);
      if (job.grantsVersion !== expectedVersion) throw new BotFault('version_conflict');
      const grant = job.grants.find((grant) => grant.id === grantId);
      if (!grant) throw new BotFault('not_found');
      if (grant.revokedAt !== null) return { affected: [] };
      const at = Date.now();
      grant.revokedAt = at;
      job.grantsVersion++;
      job.updatedAt = at;
      appendBotAudit(state, { botId: job.botId, jobId: job.id, kind: 'grant_revoked', at, reason: 'grant_revoked' });
      return { affected: this.lifecycle.markStops(state, (candidate) => candidate.id === job.id, 'grant_revoked') };
    });
    return Promise.all(affected.map((job) => this.lifecycle.observeStop(job)))
      .then(() => this.store.inspect((state) => {
        if (!state) throw new BotFault('store_unavailable');
        return this.lifecycle.job(state, sessionId);
      })).catch(committedFollowUpFailed);
  }

  async status(): Promise<BotPreviewStatus> {
    return { enabled: (await this.store.read())?.previewEnabled ?? false };
  }

  async setPreview(enabled: boolean): Promise<BotPreviewStatus> {
    const affected = await this.store.setPreview(enabled, (state) =>
      enabled ? [] : this.lifecycle.markStops(state, () => true, 'preview_disabled'));
    await Promise.all((affected ?? []).map((job) => this.lifecycle.observeStop(job))).catch(committedFollowUpFailed);
    return { enabled };
  }

  private capabilities(hostId: string) {
    if (!this.scripted || !this.sessions) return productionBotCapabilities;
    return {
      execution: 'scripted' as const,
      runners: [{
        hostId, harness: 'native', platform: process.platform, runtime: 'scripted-test', model: 'fixture',
        policyVersion: 1, status: 'scripted' as const, chatSafe: true, jobs: true, billingRoute: 'unknown' as const, checkedAt: 0
      }]
    };
  }

  async snapshot(): Promise<BotSnapshot> {
    const { owner, host, profiles, conversations, jobs, receipts, audit } = enabled(await this.store.read());
    return { schemaVersion: BOT_SCHEMA_VERSION, owner, host, capabilities: this.capabilities(host.id), profiles: profiles.map(view), conversations, jobs, receipts, audit };
  }

  private async reviewedSkills() {
    try {
      return (await this.skills.list()).filter((skill) => skill.reviewed).map(({ name, revision, description }) => ({ name, revision, description }));
    } catch {
      throw new BotFault('skill_unavailable');
    }
  }

  async catalog(): Promise<BotCatalog> {
    const { host } = enabled(await this.store.read());
    return { templates: [reviewTemplate()], hosts: [host], skills: await this.reviewedSkills(), capabilities: this.capabilities(host.id) };
  }

  async template(_id: BotTemplate['id']): Promise<BotTemplate> {
    enabled(await this.store.read());
    return reviewTemplate();
  }

  private async checkSkills(next: BotProfileInput, prior?: BotProfileInput): Promise<void> {
    const newPins = next.skills.filter((pin) => !prior?.skills.some((old) => old.name === pin.name && old.revision === pin.revision));
    if (!newPins.length) return;
    const reviewed = await this.reviewedSkills();
    if (newPins.some((pin) => !reviewed.some((skill) => skill.name === pin.name && skill.revision === pin.revision))) throw new BotFault('skill_unavailable');
  }

  create(input: BotProfileInput): Promise<BotProfile> {
    return this.store.transact(async (state) => {
      enabled(state);
      await this.checkSkills(input);
      const at = Date.now();
      const profile: StoredProfile = {
        id: randomUUID(), ownerId: state.owner.id, revisions: [{ ...input, version: 1, createdAt: at, archived: false }],
        preferences: { version: 0, text: null, updatedAt: 0 }
      };
      state.profiles.push(profile);
      appendBotAudit(state, { botId: profile.id, jobId: null, kind: 'profile_created', at, reason: null });
      return view(profile);
    });
  }

  edit(request: BotEditRequest): Promise<BotProfile> {
    return this.revise(request, request.profile);
  }

  archive(request: BotVersionRequest): Promise<BotProfile> {
    return this.revise(request, null);
  }

  private revise(request: BotVersionRequest, input: BotProfileInput | null): Promise<BotProfile> {
    return this.store.transact(async (state) => {
      const profile = find(enabled(state), request.botId);
      const prior = matchingRevision(profile, request.expectedVersion);
      if (prior.archived) throw new BotFault('archived');
      if (input) await this.checkSkills(input, prior);
      const at = Date.now();
      profile.revisions.push({ ...(input ?? prior), version: prior.version + 1, createdAt: at, archived: !input });
      appendBotAudit(state, { botId: profile.id, jobId: null, kind: input ? 'profile_edited' : 'profile_archived', at, reason: null });
      return view(profile);
    });
  }

  memoryEdit(request: BotMemoryEditRequest): Promise<BotPreferences> {
    return this.saveMemory(request, request.text);
  }

  forget(request: BotVersionRequest): Promise<BotPreferences> {
    return this.saveMemory(request, null);
  }

  private saveMemory(request: BotVersionRequest, text: string | null): Promise<BotPreferences> {
    return this.store.transact((state) => {
      const profile = find(enabled(state), request.botId);
      if (profile.preferences.version !== request.expectedVersion) throw new BotFault('version_conflict');
      const at = Date.now();
      profile.preferences = { text, version: profile.preferences.version + 1, updatedAt: at };
      appendBotAudit(state, { botId: profile.id, jobId: null, kind: text === null ? 'memory_forgotten' : 'memory_edited', at, reason: null });
      return profile.preferences;
    });
  }

  private jobBinding(preflight: BlockedPreflight): BotRunBinding | undefined {
    // Only fixture-owned strings can be granted. No workspace mounts or disk access.
    if (preflight.reasons.length !== 1 || preflight.draft.grants.some(({ projectId, access }) =>
      access !== 'read' || !this.scripted?.projects?.has(projectId))) return undefined;
    return this.binding(preflight.selection);
  }

  async preflight(draft: BotJobDraft): Promise<BotPreflight> {
    const blocked = blockedPreflight(enabled(await this.store.read()), draft);
    return this.jobBinding(blocked) ? { status: 'ready', draft, selection: blocked.selection, runner: 'scripted' } : blocked;
  }

  async start(request: BotJobStartRequest): Promise<BotJobStartResult> {
    const { draft, actionId } = request;
    const { botId, expectedVersion, projectId, brief } = draft;
    const digest = requestDigest(draft);
    let reserved: string | undefined;
    let admission: ReturnType<BotLifecycle['reserve']> | undefined;
    const { value, fresh } = await this.store.transactOnce<{ value: BotJobStartResult; fresh: boolean }>((state) => {
      enabled(state);
      const prior = state.receipts.find((r) => r.ownerId === state.owner.id && r.botId === botId && r.actionId === actionId);
      if (!prior) return undefined;
      if (prior.requestDigest !== digest) throw new BotFault('action_conflict');
      const job = state.jobs.find((job) => job.id === prior.jobId);
      if (!job) throw new BotFault('store_unavailable');
      return { fresh: false, value: job.binding === null
        ? { status: 'blocked', preflight: blockedPreflight(state, draft, true), job, receipt: prior }
        : { status: 'accepted', job, receipt: prior } };
    }, (state) => {
      const preflight = blockedPreflight(enabled(state), draft);
      const ownerId = state.owner.id;
      const at = Date.now();
      const base = { id: randomUUID(), ownerId, botId, botVersion: expectedVersion, brief, grantsVersion: 1,
        createdAt: at, updatedAt: at, grants: [] as [], workspaceRef: null, checkRequired: false as const };
      const binding = this.jobBinding(preflight);
      if (binding && projectId) {
        const job: BotBoundJob = { ...base, projectId, binding, state: 'queued', sessionId: newManagedSessionId(randomUUID()) };
        job.grants = draft.grants.map((selected) => ({ ...selected, id: randomUUID(), jobId: job.id, ownerId,
          issuedBy: ownerId, issuedAt: at, workspaceRef: 'fixture', revokedAt: null }));
        const receipt = { ownerId, botId, actionId, requestDigest: digest, jobId: job.id, sessionId: job.sessionId, createdAt: at };
        admission = this.lifecycle.reserve(state, job, (queued, controller, settled) => this.admit(queued, brief, controller, settled));
        reserved = job.id;
        state.jobs.push(job);
        state.receipts.push(receipt);
        return { fresh: true, value: { status: 'accepted', job, receipt } };
      }
      const job: BotUnlaunchedJob = { ...base, projectId, state: 'blocked', binding: null, sessionId: null };
      const receipt: BotJobReceipt = { ownerId, botId, actionId, requestDigest: digest, jobId: job.id, sessionId: null, createdAt: at };
      state.jobs.push(job);
      state.receipts.push(receipt);
      appendBotAudit(state, { botId, jobId: job.id, kind: 'job_blocked', at, reason: preflight.reasons[0] ?? 'runner_unqualified' });
      return { fresh: true, value: { status: 'blocked', preflight, job, receipt } };
    }).catch((error: unknown) => { this.lifecycle.forgetReservation(reserved); throw error; });
    if (!fresh || value.status !== 'accepted') return value;
    await this.lifecycle.dispatch().catch(committedFollowUpFailed);
    const readJob = () => this.store.inspect((state) => {
      if (!state) throw new BotFault('store_unavailable');
      return this.lifecycle.job(state, value.job.sessionId);
    }).catch(committedFollowUpFailed);
    const job = await readJob();
    // A queued reservation cannot wait on an unrelated run holding the host.
    if (job.state === 'queued') return { ...value, job };
    const admitted = await admission;
    if (admitted && admitted !== 'ready') throw new BotFault(admitted);
    return { ...value, job: await readJob() };
  }

  async chat(request: BotChatRequest): Promise<BotChatResult> {
    const controller = new AbortController();
    let reserved: string | undefined;
    const result = await this.store.transact<Extract<BotChatResult, { status: 'blocked' }> | BotConversation>((state) => {
      const { selection, reasons } = selections(enabled(state), request, null);
      blockExecution(state, selection, reasons);
      const binding = reasons.length === 1 ? this.binding(selection) : undefined;
      if (binding) {
        const conversation: BotConversation = { id: randomUUID(), botId: request.botId, botVersion: request.expectedVersion,
          ownerId: state.owner.id, sessionId: newManagedSessionId(randomUUID()), mode: 'chat-safe', binding };
        state.conversations.push(conversation);
        reserved = conversation.sessionId;
        admittingChats.set(reserved, controller);
        return conversation;
      }
      appendBotAudit(state, { botId: request.botId, jobId: null, kind: 'chat_blocked', at: Date.now(), reason: reasons[0] ?? 'runner_unqualified' });
      return { status: 'blocked', text: request.text, selection, reasons };
    }).catch((error: unknown) => {
      if (reserved) admittingChats.delete(reserved);
      throw error;
    });
    if ('status' in result) return result;
    try {
      const run = await this.admit(result, request.text, controller);
      if (!run) throw new BotFault('session_unavailable');
      const state = controller.signal.aborted ? 'cancelled' : 'running';
      void run().catch(() => this.log?.('warn', 'Vocs Bots scripted conversation failed after admission.'));
      return { status: 'accepted', conversation: result, state };
    } finally { admittingChats.delete(result.sessionId); }
  }
}
