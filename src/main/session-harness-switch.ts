/**
 * In-place harness switching and pending handoff discard controller for SessionManager.
 *
 * Owns exclusive switch/handoff admission (`switches`), runtime fencing prior to switch,
 * alternate handoff blob staging, retired-harness permission clamping, and handoff discard.
 */
import type { AppSettings, HarnessId, ModelRef, SessionEvent, SessionMeta } from '../shared/types';
import { HARNESS_BY_ID, assertRunnableHarness, closestPermissionMode } from '../shared/harness-meta';
import { hasOngoingWork } from '../shared/ongoing';
import { renderForkContext } from './fork-context';
import {
  ALTERNATE_FORK_CONTEXT_FILE,
  describeModel,
  FORK_CONTEXT_FILE,
  type ActiveSession,
  type SessionActivity,
  type SessionManagerDeps
} from './session-types';
import { errorMessage, shortId } from './util/async';

export interface SessionHarnessSwitchHost {
  store: SessionManagerDeps['store'];
  analytics: SessionManagerDeps['analytics'];
  routines: SessionManagerDeps['routines'];
  getSession(id: string): SessionMeta | undefined;
  getActive(id: string): ActiveSession | undefined;
  activity(id: string): SessionActivity;
  settings(): AppSettings;
  assertNotControlled(id: string): void;
  isAntigravityModeUpdating(id: string): boolean;
  isFastModeUpdating(id: string): boolean;
  hasUnprovenDisposal(id: string): boolean;
  hasConfigDispatch(id: string): boolean;
  bumpRuntimeSeq(id: string): void;
  stopOrdinary(id: string): Promise<void>;
  setModel(id: string, model: ModelRef): Promise<SessionMeta>;
  resolveNativeGoal(meta: Pick<SessionMeta, 'config' | 'bot'>): Promise<string | null>;
  pushSessions(): void;
  emit(sessionId: string, event: SessionEvent): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

export class SessionHarnessSwitchController {
  /** Exclusive admission across in-place harness switch and handoff discard persistence. */
  private readonly switches = new Map<string, symbol>();

  constructor(private readonly host: SessionHarnessSwitchHost) {}

  isSwitching(id: string): boolean {
    return this.switches.has(id);
  }

  assertNotSwitching(id: string): void {
    if (this.switches.has(id)) throw new Error('Wait for the harness switch to finish.');
  }

  async switchOwned(id: string, harness: HarnessId, opts: { model?: ModelRef; acpAgent?: string }): Promise<SessionMeta> {
    this.host.assertNotControlled(id);
    if (this.host.isAntigravityModeUpdating(id)) throw new Error('Wait for the Antigravity permission update to finish.');
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (meta.archived) throw new Error('Restore this session before switching harnesses.');
    assertRunnableHarness(harness);
    if (this.host.isFastModeUpdating(id)) throw new Error('Wait for the Fast mode update to finish.');
    const settings = this.host.settings();
    let targetAcpAgent: string | undefined;
    if (harness === 'acp') {
      const requested = opts.acpAgent ?? settings.acpAgents[0]?.id;
      const preset = requested ? settings.acpAgents.find((a) => a.id === requested) : undefined;
      if (!preset) {
        throw new Error(opts.acpAgent ? `Unknown ACP agent preset: ${opts.acpAgent}` : 'No ACP agent preset configured.');
      }
      targetAcpAgent = preset.id;
    }
    if (meta.config.harness === harness && (harness !== 'acp' || targetAcpAgent === meta.config.acpAgent)) {
      if (opts.model && (!meta.activeModel || meta.activeModel.provider !== opts.model.provider || meta.activeModel.model !== opts.model.model)) {
        return this.host.setModel(id, opts.model);
      }
      return meta;
    }
    if (this.host.hasUnprovenDisposal(id)) {
      throw new Error('Previous runtime disposal did not complete cleanly; stop the session or restart before switching harnesses.');
    }
    const active = this.host.getActive(id);
    const activity = this.host.activity(id);
    if (
      this.host.hasConfigDispatch(id) ||
      active?.starting ||
      active?.sharedSkillTurn ||
      active?.goalContinuationTimer ||
      active?.pendingGoalKickoff ||
      active?.deferredGoalContinuation ||
      hasOngoingWork(meta) ||
      activity.turn ||
      activity.tools ||
      activity.nativeChildren ||
      activity.processes ||
      activity.approvals ||
      activity.compacting ||
      activity.queued ||
      activity.tearingDown ||
      activity.uncertain ||
      meta.status === 'running' ||
      meta.status === 'starting' ||
      meta.status === 'awaiting'
    ) {
      throw new Error('Wait for the current turn to finish before switching harnesses.');
    }
    const token = Symbol();
    this.switches.set(id, token);
    try {
      return await this.commitHarnessSwitch(meta, harness, targetAcpAgent, opts.model ?? settings.defaultModelByHarness[harness]);
    } finally {
      if (this.switches.get(id) === token) this.switches.delete(id);
    }
  }

  private async commitHarnessSwitch(
    meta: SessionMeta,
    harness: HarnessId,
    targetAcpAgent: string | undefined,
    nextModel: ModelRef | undefined
  ): Promise<SessionMeta> {
    const { id } = meta;
    // Fence even a previously stopped runtime: ordinary Stop alone permits late callbacks.
    this.host.bumpRuntimeSeq(id);
    const priorActive = this.host.getActive(id);
    await this.host.stopOrdinary(id);
    const activity = this.host.activity(id);
    if (activity.tearingDown || activity.uncertain || priorActive?.disposalFailed || this.host.hasUnprovenDisposal(id)) {
      throw new Error('Previous runtime disposal did not complete cleanly; wait for it to stop before switching harnesses.');
    }

    const fromHarness = meta.config.harness;
    const fromAcpAgent = meta.config.acpAgent;
    const items = await this.host.store.readTranscript(id);
    const hasConversation = items.some((item) => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'plan');
    // Don't overwrite the prior pending handoff: the persisted index selects the slot only on success.
    const alternate = !!meta.pendingForkContext && !meta.pendingForkContextAlternate;
    if (hasConversation) {
      await this.host.store.writeBlob(id, alternate ? ALTERNATE_FORK_CONTEXT_FILE : FORK_CONTEXT_FILE, renderForkContext(items, fromHarness, harness, 'switch'));
    }
    // A retired session has no runtime to drain. Never transfer its background work or grants.
    const retired = fromHarness === 'native';
    if (retired) await this.host.routines?.pauseForRetirement(id);
    const nativeGoal = (await this.host.resolveNativeGoal({ config: { ...meta.config, harness }, bot: meta.bot })) ?? undefined;
    const systemPrompt = HARNESS_BY_ID[harness].capabilities.systemPrompt;
    const nextPermission = closestPermissionMode(harness, retired && meta.config.permissionMode !== 'plan' ? 'ask' : meta.config.permissionMode);
    const permissionClamped = nextPermission !== meta.config.permissionMode;
    const goalPaused = (retired || harness === 'antigravity') && meta.goal?.status === 'active';
    const nextUsage = { ...meta.usage };
    delete nextUsage.contextTokens;
    delete nextUsage.contextWindow;
    await this.host.store.commitSessionPatch(meta, {
      config: {
        ...meta.config,
        harness,
        model: nextModel,
        effort: undefined,
        fastMode: false,
        permissionMode: nextPermission,
        ...(retired ? { appendSystemPrompt: undefined, maxBudgetUsd: undefined, piRuntime: undefined } : {}),
        acpAgent: targetAcpAgent,
        codexModelProvider: undefined
      },
      activeModel: nextModel,
      activeEffort: undefined,
      fastModeStatus: { state: 'off' },
      harnessRef: {},
      harnessCommands: undefined,
      harnessCommandList: undefined,
      ongoing: undefined,
      lastError: undefined,
      usage: nextUsage,
      ...(meta.status === 'error' || meta.status === 'stopped' ? { status: 'idle', statusDetail: undefined } : {}),
      ...(goalPaused && meta.goal ? { goal: { ...meta.goal, status: 'paused', updatedAt: Date.now() } } : {}),
      nativeGoal,
      pendingAppInstructions: !systemPrompt ? true : undefined,
      pendingKnowledgeDigest: meta.knowledgeDigest && !systemPrompt ? true : undefined,
      pendingForkContext: hasConversation ? true : undefined,
      pendingForkContextAlternate: hasConversation && alternate ? true : undefined,
      ...(fromHarness === 'codex-exec' && items.some((item) => /^item_\d+$/.test(item.id)) ? { legacyExecHistory: true as const } : {}),
      updatedAt: Date.now()
    });
    this.host.analytics.touchSession(meta);
    this.host.pushSessions();
    const acpPresets = this.host.settings().acpAgents;
    const fromPreset = fromHarness === 'acp' && fromAcpAgent ? acpPresets.find((a) => a.id === fromAcpAgent) : undefined;
    const toPreset = harness === 'acp' && targetAcpAgent ? acpPresets.find((a) => a.id === targetAcpAgent) : undefined;
    const fromName = fromPreset ? `ACP (${fromPreset.name})` : HARNESS_BY_ID[fromHarness].name;
    const toName = toPreset ? `ACP (${toPreset.name})` : HARNESS_BY_ID[harness].name;
    const parts = [`Switched harness from ${fromName} to ${toName} in the same workspace.`];
    if (hasConversation) parts.push('The conversation above will be handed over as context on your next message unless you choose to continue without prior chat.');
    if (permissionClamped) parts.push(`Permission mode tightened to ${nextPermission}.`);
    if (retired) parts.push('Prior routines and active goals remain paused.');
    else if (goalPaused) parts.push('Active goal paused (Antigravity requires direct user prompts).');
    this.host.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'info', text: parts.join(' ') } });
    this.host.log('info', `[${id}] harness switched ${fromHarness} → ${harness}${targetAcpAgent ? `:${targetAcpAgent}` : ''} (model=${describeModel(meta.activeModel)} permissions=${meta.config.permissionMode} cwd=${meta.cwd}${hasConversation ? '; handoff queued' : ''})`);
    return meta;
  }

  /** Clears a pending cross-harness/fork conversation handoff while keeping the workspace and local transcript. */
  async discardPendingHandoff(id: string): Promise<SessionMeta> {
    this.host.assertNotControlled(id);
    if (this.host.isAntigravityModeUpdating(id)) throw new Error('Wait for the Antigravity permission update to finish.');
    if (this.host.isFastModeUpdating(id)) throw new Error('Wait for the Fast mode update to finish.');
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (meta.archived) throw new Error('Restore this session before changing its handoff.');
    if (!meta.pendingForkContext) return meta;
    const active = this.host.getActive(id);
    const activity = this.host.activity(id);
    if (
      this.host.hasConfigDispatch(id) ||
      active?.starting ||
      active?.sharedSkillTurn ||
      hasOngoingWork(meta) ||
      activity.turn ||
      activity.tools ||
      activity.nativeChildren ||
      activity.approvals ||
      activity.compacting ||
      activity.queued ||
      activity.tearingDown ||
      activity.uncertain ||
      meta.status === 'running' ||
      meta.status === 'starting' ||
      meta.status === 'awaiting'
    ) {
      throw new Error('Wait for the current turn to finish before changing the pending handoff.');
    }
    const token = Symbol();
    this.switches.set(id, token);
    try {
      await this.host.store.commitSessionPatch(meta, {
        pendingForkContext: undefined,
        pendingForkContextAlternate: undefined,
        updatedAt: Date.now()
      });
      await Promise.all([
        this.host.store.deleteBlob(id, FORK_CONTEXT_FILE).catch((e) => this.host.log('warn', `[${id}] delete handoff blob failed: ${errorMessage(e)}`)),
        this.host.store.deleteBlob(id, ALTERNATE_FORK_CONTEXT_FILE).catch((e) => this.host.log('warn', `[${id}] delete alternate handoff blob failed: ${errorMessage(e)}`))
      ]);
      this.host.pushSessions();
      this.host.emit(id, {
        type: 'item.upsert',
        item: {
          id: shortId('i_'),
          kind: 'info',
          ts: Date.now(),
          level: 'info',
          text: 'Continuing without sending prior chat context. Your workspace and local transcript are unchanged.'
        }
      });
      this.host.log('info', `[${id}] pending conversation handoff discarded by user`);
      return meta;
    } finally {
      if (this.switches.get(id) === token) this.switches.delete(id);
    }
  }
}
