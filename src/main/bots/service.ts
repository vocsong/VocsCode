import { randomUUID } from 'node:crypto';
import {
  BOT_SCHEMA_VERSION, type BotBlockReason, type BotCatalog, type BotChatRequest, type BotChatResult,
  type BotEditRequest, type BotJobDraft, type BotJobStartRequest, type BotJobStartResult,
  type BotMemoryEditRequest, type BotPreferences, type BotPreflight, type BotPreviewStatus,
  type BotProfile, type BotProfileInput, type BotSelection, type BotSnapshot, type BotTemplate, type BotVersionRequest
} from '../../shared/bots';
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

function selections(state: BotState, request: BotVersionRequest, hostOverrideId: string | null) {
  const revision = matchingRevision(find(state, request.botId), request.expectedVersion);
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

function blockedPreflight(state: BotState, draft: BotJobDraft): BlockedPreflight {
  const { selection, reasons } = selections(state, draft, draft.hostOverrideId);
  if (!/[^\s\p{Cf}]/u.test(draft.brief)) reasons.push('brief_required');
  if (!draft.projectId) reasons.push('project_required');
  blockExecution(state, selection, reasons);
  return { status: 'blocked', draft, selection, reasons };
}

/** Production composition takes private storage and reviewed skills only, never runtime dependencies. */
export class BotService {
  constructor(private readonly store: BotStore, private readonly skills: Pick<SharedSkillsStore, 'list'>) {}

  async status(): Promise<BotPreviewStatus> {
    return { enabled: (await this.store.read())?.previewEnabled ?? false };
  }

  async setPreview(enabled: boolean): Promise<BotPreviewStatus> {
    if (!enabled && !(await this.store.read())) return { enabled: false };
    return this.store.transact((state) => {
      state.previewEnabled = enabled;
      return { enabled };
    });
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

  async preflight(draft: BotJobDraft): Promise<BotPreflight> {
    return blockedPreflight(enabled(await this.store.read()), draft);
  }

  start(request: BotJobStartRequest): Promise<BotJobStartResult> {
    return this.store.transact((state) => {
      const preflight = blockedPreflight(enabled(state), request.draft);
      appendBotAudit(state, { botId: request.draft.botId, jobId: null, kind: 'job_blocked', at: Date.now(), reason: preflight.reasons[0] ?? 'runner_unqualified' });
      return { status: 'blocked', preflight };
    });
  }

  chat(request: BotChatRequest): Promise<BotChatResult> {
    return this.store.transact((state) => {
      const { selection, reasons } = selections(enabled(state), request, null);
      blockExecution(state, selection, reasons);
      appendBotAudit(state, { botId: request.botId, jobId: null, kind: 'chat_blocked', at: Date.now(), reason: reasons[0] ?? 'runner_unqualified' });
      return { status: 'blocked', text: request.text, selection, reasons };
    });
  }
}
