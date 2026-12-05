import { createHash, randomUUID } from 'node:crypto';
import {
  BOT_SCHEMA_VERSION, type BotBlockReason, type BotCatalog, type BotChatRequest, type BotChatResult,
  type BotEditRequest, type BotJobDraft, type BotJobReceipt, type BotJobStartRequest, type BotJobStartResult, type BotUnlaunchedJob,
  type BotConversation, type BotRunBinding, type BotBoundJob, type BotMemoryEditRequest, type BotPreferences, type BotPreflight, type BotPreviewStatus,
  type BotProfile, type BotProfileInput, type BotSelection, type BotSnapshot, type BotTemplate, type BotVersionRequest
} from '../../shared/bots';
import { HARNESSES } from '../../shared/harness-meta';
import type { ManagedSessionProvenance } from '../../shared/session-types';
import { newManagedSessionId } from '../managed-session';
import type { SessionManager } from '../session-manager';
import type { ScriptedBotRunner, PublishScriptedEvent } from './scripted-seam';
import type { SharedSkillsStore } from '../shared-skills';
import { productionBotCapabilities } from './runners';
import { appendBotAudit, BotFault, type BotState, type BotStore } from './store';

type StoredProfile = BotState['profiles'][number];
type BlockedPreflight = Extract<BotPreflight, { status: 'blocked' }>;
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
  constructor(
    private readonly store: BotStore, private readonly skills: Pick<SharedSkillsStore, 'list'>,
    private readonly sessions?: Pick<SessionManager, 'runManaged' | 'managedHistory' | 'requestManagedStop'>,
    private readonly scripted?: ScriptedBotRunner,
    private readonly publish?: PublishScriptedEvent
  ) {}

  private binding(selection: BotSelection): BotRunBinding | undefined {
    if (!this.scripted || !this.sessions || !HARNESSES.some(({ id }) => id === selection.harness) || !selection.harness || !selection.model) return undefined;
    return { hostId: selection.hostId, harness: selection.harness, model: selection.model, billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' };
  }

  private origin(run: BotBoundJob | BotConversation): ManagedSessionProvenance {
    if (run.binding.runner !== 'scripted') throw new BotFault('not_found');
    const base = { version: 1, botId: run.botId, runner: 'scripted' } as const;
    return 'mode' in run ? { ...base, conversationId: run.id } : { ...base, jobId: run.id };
  }

  private async launch(run: BotBoundJob | BotConversation, text: string): Promise<void> {
    const harness = HARNESSES.find(({ id }) => id === run.binding.harness)?.id;
    const runner = this.scripted;
    if (!harness || !runner || !this.sessions) throw new BotFault('store_unavailable');
    try {
      await this.sessions.runManaged(run.sessionId, this.origin(run), harness, run.binding.model, text,
        (emit, signal) => runner.run({ kind: 'mode' in run ? 'conversation' : 'job', text }, emit, signal),
        (envelope) => this.publish?.({ runner: 'scripted', envelope }));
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
    const status = this.sessions?.requestManagedStop(sessionId, origin);
    if (!status) throw new BotFault('not_found');
    return { status };
  }

  async status(): Promise<BotPreviewStatus> {
    return { enabled: (await this.store.read())?.previewEnabled ?? false };
  }

  async setPreview(enabled: boolean): Promise<BotPreviewStatus> {
    return this.store.setPreview(enabled);
  }

  async snapshot(): Promise<BotSnapshot> {
    const { owner, host, profiles, conversations, jobs, receipts, audit } = enabled(await this.store.read());
    return { schemaVersion: BOT_SCHEMA_VERSION, owner, host, capabilities: productionBotCapabilities, profiles: profiles.map(view), conversations, jobs, receipts, audit };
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
    return { templates: [reviewTemplate()], hosts: [host], skills: await this.reviewedSkills(), capabilities: productionBotCapabilities };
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
    // Fixtures never mount a project or issue a real repo grant. A requested grant is not ignored.
    if (preflight.reasons.length !== 1 || preflight.draft.grants.length) return undefined;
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
        const receipt = { ownerId, botId, actionId, requestDigest: digest, jobId: job.id, sessionId: job.sessionId, createdAt: at };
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
    });
    if (fresh && value.status === 'accepted') await this.launch(value.job, brief);
    return value;
  }

  async chat(request: BotChatRequest): Promise<BotChatResult> {
    const result = await this.store.transact<BotChatResult>((state) => {
      const { selection, reasons } = selections(enabled(state), request, null);
      blockExecution(state, selection, reasons);
      const binding = reasons.length === 1 ? this.binding(selection) : undefined;
      if (binding) {
        const conversation: BotConversation = { id: randomUUID(), botId: request.botId, botVersion: request.expectedVersion,
          ownerId: state.owner.id, sessionId: newManagedSessionId(randomUUID()), mode: 'chat-safe', binding };
        state.conversations.push(conversation);
        return { status: 'accepted', conversation };
      }
      appendBotAudit(state, { botId: request.botId, jobId: null, kind: 'chat_blocked', at: Date.now(), reason: reasons[0] ?? 'runner_unqualified' });
      return { status: 'blocked', text: request.text, selection, reasons };
    });
    if (result.status === 'accepted') await this.launch(result.conversation, request.text);
    return result;
  }
}
