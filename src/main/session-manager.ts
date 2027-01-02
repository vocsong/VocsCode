/** Owns sessions: transcripts, approvals, goals, worktrees, and resuming a session after a restart. */
import path from 'node:path';
import { computeJob } from './bot-compute-gate';
import type {
  ApprovalDecision,
  ApprovalResponse,
  ApprovalRequest,
  AppSettings,
  BotSessionTag,
  CreateSessionRequest,
  EffortLevel,
  GitMergeMethod,
  HarnessId,
  HarnessRef,
  ModelRef,
  PermissionMode,
  SessionEvent,
  SessionEventEnvelope,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../shared/types';
import { handoffSuggestion } from './merge-suggestion';
import { fastModeSupport } from '../shared/fast-mode';
import { HARNESS_BY_ID, assertPermissionModeOffered, assertRunnableHarness, closestPermissionMode } from '../shared/harness-meta';
import { hasOngoingWork, sameOngoingItems, type OngoingItem } from '../shared/ongoing';
import { isAccepted, validateQuestionResponse } from '../shared/question-response';
import { createAdapter } from './harness/registry';
import { ownedAdapter } from './process-context';
import { removeFiles, retainAnswerImages } from './message-files';
import { builtinServerIds, resolveForSession } from './mcp';
import type { ApprovalDraft, HarnessContext } from './harness/types';
import { gitRoot, type PrRef } from './git';
import { ensureSessionTempDir, sessionTempDir } from './session-env';
import { WorktreeLeaseConflictError, type WorktreeLeaseInfo, type WorktreeLeaseMode } from '../shared/worktree-leases';
import { WorktreeLeaseManager } from './worktree-leases';
import { isValidRunId, listSubagentRuns, readSubagentRun } from './subagents';
import { subagentSupport, type AgentTypeInfo, type SubagentRun, type SubagentRunSummary } from '../shared/subagents';
import { enrichModelsFromProviders } from './models/static-models';
import { applyModelOverrides } from '../shared/model-overrides';
import { deferred, errorMessage, shortId } from './util/async';
import { readJson, writeJson } from './util/fs';
import type { TranscriptPage } from '../shared/transcript-page';
import type { LimitedTurn } from '../shared/usage-limit';
import { generateSessionTitle } from './session-title';
import type { ParsedChatImport } from './chat-import';
import { SessionCompactionController } from './session-compaction';
import { ControlledStartRefused, SessionControlledController } from './session-controlled';
import { SessionDispatchController, type HostDelivery } from './session-dispatch';
import { forkSession } from './session-fork';
import { SessionGitStateController } from './session-git-state';
import { SessionGoalController, type GoalAction, type GoalActionOpts } from './session-goal';
import { SessionHarnessSwitchController } from './session-harness-switch';
import { SessionLifecycleController } from './session-lifecycle';
import { SessionPreamble } from './session-preamble';
import { SessionStreamController } from './session-stream';
import { SessionTranscriptController } from './session-transcript';
import {
  describeModel,
  describeResume,
  isPlaceholderTitle,
  type ActiveSession,
  type ControlledTurnResult,
  type SessionActivity,
  type SessionManagerDeps,
  type SharedSkillResolver
} from './session-types';
import { canReview } from '../shared/review';
import type { Routine } from '../shared/routines';
import type { RoutineDelivery, RoutineSessionState } from './routines/scheduler';

export type { ControlledTurnResult, SessionActivity, SessionManagerDeps };

/** An ordinary Stop gives a disposing adapter this long (above every adapter's own shutdown
 * deadline) before the session is released anyway; the disposal itself carries on regardless. */
const ORDINARY_DISPOSE_WAIT_MS = 20_000;

const SHARED_SKILL_RUNTIME_ERROR = 'The harness reported an error during the Shared skill turn.';

/** Title calls per session per run: one on the first message, one more if that one came back empty. */
const MAX_TITLE_ATTEMPTS = 2;

/** A crash can lose routine details (usage, title, harness details) from the last `PERSIST_MAX_WAIT_MS` at most. */
const PERSIST_WAIT_MS = 750;
const PERSIST_MAX_WAIT_MS = 2000;
const PUSH_WAIT_MS = 100;

export class SessionManager {
  private active = new Map<string, ActiveSession>();
  /** No turn or second settings change may race a premium-speed transition. */
  private fastModeUpdates = new Set<string>();
  /** Hold turn admission while Antigravity acknowledges and persists a permission change. */
  private antigravityModeUpdates = new Set<string>();
  /** Count ordinary operations across awaits; callers do not exclude one another. */
  private configDispatches = new Map<string, number>();
  /** Sessions whose previous runtime disposal failed or left writers unproven; cleared on explicit Stop or deletion. */
  private unprovenDisposals = new Set<string>();
  /** Last runtime created per session. An ordinary runtime is fenced only once a newer one exists. */
  private runtimeSeq = new Map<string, number>();
  /** Ordinary runtimes still disposing after Stop released their session. Controlled turns only:
   * they never block the session itself. */
  private retiring = new Map<string, Set<ActiveSession>>();
  /** How many callers keep each session's lease. See `keepLease`. */
  private readonly keptLeases = new Map<string, number>();
  private listeners = new Set<(env: SessionEventEnvelope) => void>();
  // Builders are app-owned, so they can outlive a harness runtime or precede its startup.
  private builderItems = new Map<string, OngoingItem[]>();
  /** Sessions whose routine changes wait for the next shared index write. */
  private pendingPersists = new Set<string>();
  private persistTimer: NodeJS.Timeout | undefined;
  /** When the waiting changes are written even if more keep arriving. */
  private persistBy = 0;
  private pushTimer: NodeJS.Timeout | undefined;
  /**
   * Title calls made for a session this run. A failed call leaves the placeholder, so the next
   * message retries with more context — but an unattended goal session sends many messages, and
   * none of them should pay for a title model that is not answering.
   */
  private titleAttempts = new Map<string, number>();
  /** The latest title request for each session; a newer completed turn supersedes it. */
  private titleInFlight = new Map<string, symbol>();
  /** Event sequence, monotonic for the lifetime of this manager; see `publish`. */
  private seq = 0;

  private readonly gitState: SessionGitStateController;
  private readonly compaction: SessionCompactionController;
  private readonly goals: SessionGoalController;
  private readonly stream: SessionStreamController;
  private readonly harnessSwitch: SessionHarnessSwitchController;
  private readonly transcripts: SessionTranscriptController;
  private readonly controlled: SessionControlledController;
  private readonly lifecycle: SessionLifecycleController;
  private readonly dispatch: SessionDispatchController;

  private readonly preamble: SessionPreamble;
  readonly leases: WorktreeLeaseManager;

  constructor(private readonly deps: SessionManagerDeps) {
    this.leases = deps.leases ?? new WorktreeLeaseManager({ diagnostics: deps.diagnostics, log: deps.log });
    this.preamble = new SessionPreamble(deps);
    this.gitState = new SessionGitStateController({
      listSessions: () => this.deps.store.list(),
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      sessionDir: (id) => this.deps.store.sessionDir(id),
      sessionPrRefs: (id, opts) => this.sessionPrRefs(id, opts),
      schedulePersist: (meta) => this.schedulePersist(meta),
      pushSessions: () => this.pushSessions(),
      log: (level, message) => this.deps.log(level, message)
    });
    this.compaction = new SessionCompactionController({
      assertNotControlled: (id) => this.assertNotControlled(id),
      isControlled: (id) => this.controlled.has(id),
      getActive: (id) => this.active.get(id),
      getSession: (id) => this.get(id),
      settings: () => this.settings(),
      contextLimit: (meta) => meta.bot ? this.deps.bots?.contextLimit?.(meta) : undefined,
      outOfUsage: (meta) => !!meta.bot && this.deps.bots?.outOfUsage?.(meta) === true,
      settled: (id) => { if (!this.dispatch.releaseHeld(id)) this.pushSessions(); },
      note: (id, text, level) => this.note(id, text, level),
      log: (level, message) => this.deps.log(level, message)
    });
    this.goals = new SessionGoalController({
      listSessions: () => this.deps.store.list(),
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      isControlled: (id) => this.controlled.has(id),
      settings: () => this.settings(),
      upsertSession: (meta) => this.deps.store.upsert(meta),
      schedulePersist: (meta) => this.schedulePersist(meta),
      pushSessions: () => this.pushSessions(),
      emit: (sessionId, event) => this.emit(sessionId, event),
      sendGoalPrompt: (sessionId, input) => this.dispatch.sendAs(sessionId, input, 'goal'),
      notify: (sessionId, title, body) => this.deps.notify(sessionId, title, body),
      log: (level, message) => this.deps.log(level, message)
    });
    this.stream = new SessionStreamController({
      getActive: (id) => this.active.get(id),
      getBuilders: (id) => this.builderItems.get(id),
      getSession: (id) => this.get(id),
      isControlled: (id) => this.controlled.has(id),
      isViewing: (id) => this.deps.isViewing?.(id) ?? false,
      isQuiet: (meta, turn) => this.isQuiet(meta, turn),
      appendTranscript: (sessionId, item) => this.appendTranscript(sessionId, item),
      writeTranscriptItem: (sessionId, item) => this.controlled.trackWrite(sessionId, this.deps.store.appendTranscript(sessionId, item)),
      publish: (sessionId, event) => this.publish(sessionId, event),
      schedulePersist: (meta) => this.schedulePersist(meta),
      pushSessions: () => this.pushSessions(),
      notify: (sessionId, title, body, soundEvent) => this.deps.notify(sessionId, title, body, soundEvent),
      advanceGoalContinuation: (meta, active) => this.goals.advanceContinuation(meta, active)
    });
    this.harnessSwitch = new SessionHarnessSwitchController({
      get store() { return deps.store; },
      get analytics() { return deps.analytics; },
      get routines() { return deps.routines; },
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      activity: (id) => this.activity(id),
      settings: () => this.settings(),
      assertNotControlled: (id) => this.assertNotControlled(id),
      isAntigravityModeUpdating: (id) => this.antigravityModeUpdates.has(id),
      isFastModeUpdating: (id) => this.fastModeUpdates.has(id),
      hasUnprovenDisposal: (id) => this.unprovenDisposals.has(id),
      hasConfigDispatch: (id) => this.configDispatches.has(id),
      bumpRuntimeSeq: (id) => { this.runtimeSeq.set(id, (this.runtimeSeq.get(id) ?? 0) + 1); },
      stopOrdinary: (id) => this.stopOrdinary(id),
      setModel: (id, model) => this.setModel(id, model),
      resolveNativeGoal: (meta) => this.goals.resolveNativeGoal(meta),
      pushSessions: () => this.pushSessions(),
      emit: (sessionId, event) => this.emit(sessionId, event),
      log: (level, message) => this.deps.log(level, message)
    });
    this.transcripts = new SessionTranscriptController({
      get store() { return deps.store; },
      get analytics() { return deps.analytics; },
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      isControlled: (id) => this.controlled.has(id),
      currentSeq: () => this.seq,
      settings: () => this.settings(),
      transcript: (id) => this.transcript(id),
      resetStreamCheckpoints: (active) => this.stream.resetCheckpoints(active),
      emit: (sessionId, event) => this.emit(sessionId, event),
      log: (level, message) => this.deps.log(level, message)
    });
    this.controlled = new SessionControlledController({
      get store() { return deps.store; },
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      hasRetiring: (id) => !!this.retiring.get(id)?.size,
      activity: (id) => this.activity(id),
      assertNotControlled: (id) => this.assertNotControlled(id),
      hasConfigDispatch: (id) => this.configDispatches.has(id),
      isFastModeUpdating: (id) => this.fastModeUpdates.has(id),
      createSessionWithId: (req, id, controlCreation, confineTo) => this.lifecycle.createWithId(req, id, controlCreation, confineTo),
      acquireTurnLease: (meta) => this.acquireTurnLease(meta),
      releaseLease: (id, reason) => this.leases.release(id, reason),
      ensureActive: (id) => this.ensureActive(id),
      disposeRuntime: (id, active, status) => this.disposeRuntime(id, active, status),
      cancelApprovals: (id, active, note) => this.cancelApprovals(id, active, note),
      cancelPersist: (id) => this.cancelPersist(id),
      preparePreamble: (id, input) => this.preamble.prepare(id, input),
      consumePreamble: (id) => this.preamble.consume(id),
      flushLive: (id, active, settle) => this.stream.flushLive(id, active, settle),
      emit: (sessionId, event) => this.emit(sessionId, event)
    });
    this.lifecycle = new SessionLifecycleController({
      get store() { return deps.store; },
      get settingsStore() { return deps.settings; },
      get analytics() { return deps.analytics; },
      get routines() { return deps.routines; },
      get diagnostics() { return deps.diagnostics; },
      get recordRestorePoint() { return deps.recordRestorePoint; },
      get getSecret() { return deps.getSecret; },
      hasKnowledgeDigest: () => !!this.deps.knowledgeDigest,
      leases: this.leases,
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      hasActiveOrRetiring: (id) => this.active.has(id) || !!this.retiring.get(id)?.size,
      activity: (id) => this.activity(id),
      settings: () => this.settings(),
      leaseOwnerGroup: (bot) => this.leaseOwnerGroup(bot),
      assertNotBotOwned: (id) => this.assertNotBotOwned(id),
      withoutControlled: (id, op) => this.withoutControlled(id, op),
      hasConfigDispatch: (id) => this.configDispatches.has(id),
      hasSharedSkillAdmission: (id) => this.dispatch.hasSharedSkillAdmission(id),
      hasPersistTimer: (id) => this.pendingPersists.has(id),
      isFastModeUpdating: (id) => this.fastModeUpdates.has(id),
      isAntigravityModeUpdating: (id) => this.antigravityModeUpdates.has(id),
      isSwitchingHarness: (id) => this.harnessSwitch.isSwitching(id),
      primeKnowledge: (meta) => this.preamble.primeKnowledge(meta),
      harnessGoal: (harness) => this.goals.harnessGoal(harness),
      kickoffGoalPrompt: (goal) => this.goals.kickoffPrompt(goal),
      initPendingMerges: (meta) => this.transcripts.initPendingMerges(meta),
      preserveUserInputs: (meta, items) => this.transcripts.preserveUserInputs(meta, items),
      scheduleTranscriptCompaction: (id, reason) => this.transcripts.scheduleCompaction(id, reason),
      cancelPersist: (id) => this.cancelPersist(id),
      cancelGitState: (id) => this.gitState.cancel(id),
      clearTitleState: (id) => {
        this.titleAttempts.delete(id);
        this.titleInFlight.delete(id);
      },
      clearUnprovenDisposal: (id) => {
        this.unprovenDisposals.delete(id);
      },
      stop: (id) => this.stop(id),
      dispatchSharedSkill: (id, text, resolve, expected, onRecorded) => this.dispatch.dispatchSharedSkill(id, text, resolve, expected, onRecorded),
      send: (id, input) => this.send(id, input),
      sendAs: (id, input, source, originalText) => this.dispatch.sendAs(id, input, source, originalText),
      scheduleLlmTitle: (id, source) => this.scheduleLlmTitle(id, source),
      recordDirectUserActivity: (meta, ts) => this.dispatch.recordDirectUserActivity(meta, ts),
      note: (id, text, level) => this.note(id, text, level),
      pushSessions: () => this.pushSessions(),
      emit: (sessionId, event) => this.emit(sessionId, event),
      log: (level, message) => this.deps.log(level, message)
    });
    this.dispatch = new SessionDispatchController({
      get store() { return deps.store; },
      get analytics() { return deps.analytics; },
      get routines() { return deps.routines; },
      get bots() { return deps.bots; },
      getSession: (id) => this.get(id),
      getActive: (id) => this.active.get(id),
      hasRetiring: (id) => !!this.retiring.get(id)?.size,
      activity: (id) => this.activity(id),
      configDispatchCount: (id) => this.configDispatches.get(id) ?? 0,
      isControlled: (id) => this.controlled.has(id),
      isHousekeeping: (id) => this.lifecycle.isHousekeeping(id),
      isSwitchingHarness: (id) => this.harnessSwitch.isSwitching(id),
      isFastModeUpdating: (id) => this.fastModeUpdates.has(id),
      isAntigravityModeUpdating: (id) => this.antigravityModeUpdates.has(id),
      hasUnprovenDisposal: (id) => this.unprovenDisposals.has(id),
      assertNotControlled: (id) => this.assertNotControlled(id),
      assertNotSwitchingHarness: (id) => this.assertNotSwitchingHarness(id),
      assertNoReview: (id) => this.assertNoReview(id),
      withoutControlled: (id, op) => this.withoutControlled(id, op),
      withConfigDispatch: (id, op) => this.withConfigDispatch(id, op),
      acquireTurnLeaseSync: (meta, override) => this.acquireTurnLeaseSync(meta, override),
      acquireTurnLease: (meta, override) => this.acquireTurnLease(meta, override),
      releaseLeaseIfIdle: (id, reason, allowPending) => this.releaseLeaseIfIdle(id, reason, allowPending),
      compactBeforeTurn: (id) => this.compaction.beforeTurn(id),
      ensureActive: (id, beforeStart) => this.ensureActive(id, beforeStart),
      stopOrdinary: (id) => this.stopOrdinary(id),
      interrupt: (id) => this.interrupt(id),
      cancelApprovals: (id, active, note) => this.cancelApprovals(id, active, note),
      preparePreamble: (id, input) => this.preamble.prepare(id, input),
      consumePreamble: (id, source) => this.preamble.consume(id, source),
      preserveUserInputs: (meta, items) => this.transcripts.preserveUserInputs(meta, items),
      resetStreamCheckpoints: (active) => this.stream.resetCheckpoints(active),
      resetMergeState: (meta, active) => this.transcripts.resetMergeState(meta, active),
      transcript: (id) => this.transcript(id),
      scheduleLlmTitle: (id, source) => this.scheduleLlmTitle(id, source),
      schedulePersist: (meta) => this.schedulePersist(meta),
      pushSessions: () => this.pushSessions(),
      note: (id, text, level) => this.note(id, text, level),
      emit: (sessionId, event) => this.emit(sessionId, event),
      log: (level, message) => this.deps.log(level, message)
    });
  }

  list({ refreshGit = true }: { refreshGit?: boolean } = {}): SessionMeta[] {
    const list = this.deps.store.list();
    if (!refreshGit) return list;
    this.gitState.scheduleRestoredChecks(list);
    return list;
  }

  get(id: string): SessionMeta | undefined {
    return this.deps.store.get(id);
  }

  /** Active canonical `cwd` leases globally or for one checkout directory. */
  listLeases(cwd?: string): Promise<WorktreeLeaseInfo[]> {
    return this.leases.list(cwd);
  }

  /** Session IDs that currently hold a live or retiring harness runtime. */
  activeSessionIds(): ReadonlySet<string> {
    const ids = new Set<string>(this.active.keys());
    for (const [id, retiring] of this.retiring.entries()) {
      if (retiring.size) ids.add(id);
    }
    return ids;
  }

  private leaseMode(meta: Pick<SessionMeta, 'config' | 'bot'>): WorktreeLeaseMode {
    // A reviewer only reads, and only its own copy, whatever its settings say.
    if (meta.bot?.role === 'chat' || meta.bot?.role === 'review') return 'read';
    return closestPermissionMode(meta.config.harness, meta.config.permissionMode) === 'plan' ? 'read' : 'write';
  }

  private leaseOwnerGroup(bot: SessionMeta['bot'] | undefined): string | undefined {
    return bot?.role === 'job' ? `job:${bot.jobId}` : undefined;
  }

  private acquireTurnLeaseSync(meta: SessionMeta, override?: boolean): void {
    const result = this.leases.acquireSync({
      sessionId: meta.id,
      title: meta.title,
      cwd: meta.cwd,
      mode: this.leaseMode(meta),
      override,
      ownerGroup: this.leaseOwnerGroup(meta.bot)
    });
    if (!result.ok) throw new WorktreeLeaseConflictError(result.conflict);
  }

  private async acquireTurnLease(meta: SessionMeta, override?: boolean): Promise<void> {
    const result = await this.leases.acquire({
      sessionId: meta.id,
      title: meta.title,
      cwd: meta.cwd,
      mode: this.leaseMode(meta),
      override,
      ownerGroup: this.leaseOwnerGroup(meta.bot)
    });
    if (!result.ok) throw new WorktreeLeaseConflictError(result.conflict);
  }

  /**
   * Keeps a session's lease while what it started is being ended, though its harness is gone. Call the result once
   * that is over: the lease goes then, unless the session is at work again. Archiving, moving or deleting it doesn't wait.
   */
  keepLease(id: string): () => void {
    this.keptLeases.set(id, (this.keptLeases.get(id) ?? 0) + 1);
    let kept = true;
    return () => {
      if (!kept) return;
      kept = false;
      const others = (this.keptLeases.get(id) ?? 1) - 1;
      if (others) { this.keptLeases.set(id, others); return; }
      this.keptLeases.delete(id);
      this.releaseLeaseIfIdle(id, 'dispose');
      // A command that ran on can have held files in there open.
      if (!this.active.has(id) && !this.retiring.get(id)?.size) void this.lifecycle.cleanSessionTemp(id, true);
    };
  }

  /** For a session that stands still, but whose commands may not. */
  private dropLease(id: string, reason: string): void {
    if (!this.keptLeases.has(id)) this.leases.release(id, reason);
  }

  private releaseLeaseIfIdle(id: string, reason: string, allowPending = false): void {
    const meta = this.get(id);
    const active = this.active.get(id);
    if (
      active &&
      !active.tearingDown &&
      (active.starting || active.adapter.busy || (!allowPending && active.turnPending) || active.approvals.size > 0)
    ) {
      return;
    }
    if (meta && !meta.archived && hasOngoingWork(meta) && active && !active.tearingDown) {
      return;
    }
    if (this.dispatch.hasHeld(id)) return;
    this.dropLease(id, reason);
  }

  /** True when any live or retiring adapter process is using one of `harnesses`. */
  hasLiveHarness(harnesses: readonly HarnessId[]): boolean {
    if (!harnesses.length) return false;
    const set = new Set<HarnessId>(harnesses);
    for (const id of this.active.keys()) {
      const harness = this.get(id)?.config.harness;
      if (harness && set.has(harness)) return true;
    }
    for (const [id, retiring] of this.retiring.entries()) {
      if (!retiring.size) continue;
      const harness = this.get(id)?.config.harness;
      if (harness && set.has(harness)) return true;
    }
    return false;
  }

  /** Replace the Builders source for every Lead, including those without a live adapter. */
  replaceBuilderActivity(bySession: ReadonlyMap<string, OngoingItem[]>): void {
    for (const id of new Set([...this.builderItems.keys(), ...bySession.keys()])) {
      this.replaceBuilderItems(id, bySession.get(id) ?? []);
    }
  }

  private replaceBuilderItems(id: string, sample: OngoingItem[]): void {
    const meta = this.get(id);
    const items = meta && !meta.archived ? sample : [];
    if (sameOngoingItems(this.builderItems.get(id), items)) return;
    if (meta) this.emit(id, { type: 'ongoing', source: 'builders', items });
    else this.builderItems.delete(id);
  }

  /** Observers see normalized events only after the manager has updated its own bookkeeping. */
  subscribe(listener: (env: SessionEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  activity(id: string): SessionActivity {
    const active = this.active.get(id);
    // A Stopped ordinary runtime may still be disposing; it can still write, so admission sees it.
    const retiring = !!this.retiring.get(id)?.size;
    const writers = active?.adapter.workspaceWriterState?.();
    const state = {
      active: !!active || retiring,
      starting: !!active?.starting && active.startupDispatched,
      turn: !!(active?.turnPending || (active?.adapter.busy && !active.compactionInFlight)),
      tools: active ? [...active.liveItems.values()].filter((item) => item.kind === 'tool' && item.status === 'running').length : 0,
      nativeChildren: active ? [...active.nativeChildren.values()].filter((child) => child.running).length : 0,
      processes: writers === 'active',
      approvals: active?.approvals.size ?? 0,
      compacting: !!active?.compactionInFlight,
      queued: (this.get(id)?.queued ?? 0) + (this.controlled.has(id) ? 1 : 0),
      tearingDown: !!active?.tearingDown || retiring,
      uncertain: !!active?.uncertain || writers === 'unknown',
    };
    return { ...state, quiescent: !state.starting && !state.turn && !state.tools && !state.nativeChildren && !state.processes && !state.approvals && !state.compacting && !state.queued && !state.tearingDown && !state.uncertain };
  }

  private settings(): AppSettings {
    return this.deps.settings.get();
  }

  private pushSessions(): void {
    clearTimeout(this.pushTimer);
    this.pushTimer = undefined;
    this.deps.pushSessions(this.list());
  }

  /** For usage and details, which a busy session reports in bursts. A status change or a new session goes out at once. */
  private pushSessionsSoon(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => this.pushSessions(), PUSH_WAIT_MS);
    this.pushTimer.unref?.();
  }

  /** All sessions share one write, once changes pause or the longest wait is up. */
  private schedulePersist(meta: SessionMeta): void {
    meta.updatedAt = Date.now();
    this.deps.store.markDirty?.(meta.id);
    const now = performance.now();
    if (!this.persistTimer) this.persistBy = now + PERSIST_MAX_WAIT_MS;
    this.pendingPersists.add(meta.id);
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => void this.writePendingPersists('meta persist failed'), Math.max(0, Math.min(PERSIST_WAIT_MS, this.persistBy - now)));
  }

  private cancelPersist(id: string): void {
    this.pendingPersists.delete(id);
  }

  /** Never rejects, and never brings back a session deleted in the meantime. */
  private async writePendingPersists(failure: string): Promise<void> {
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    const metas = [...this.pendingPersists].map((id) => this.deps.store.get(id)).filter((meta) => !!meta);
    this.pendingPersists.clear();
    await Promise.all(metas.map((meta) =>
      this.controlled.trackWrite(meta.id, Promise.resolve(this.deps.store.upsert(meta))).catch((e) => this.deps.log('warn', `[${meta.id}] ${failure}: ${errorMessage(e)}`))
    ));
  }

  /** Re-runs the PR/merge state check after a local /pr or /merge completes outside a turn. */
  refreshGitState(id: string): void {
    this.gitState.refresh(id);
  }

  /** Appends a persistent info line to a session's transcript (renderer-visible, survives restart). */
  note(id: string, text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level, text } });
  }

  private postMergeRequest(id: string, input: unknown, source: 'tool' | 'handoff', connected = () => true): boolean | Promise<boolean> {
    return this.transcripts.postMergeRequest(id, input, source, connected);
  }

  resolveMergeCard(id: string, item: Extract<TranscriptItem, { kind: 'info' }>, outcome: 'merged' | 'dismissed', method?: GitMergeMethod): void {
    this.transcripts.resolveMergeCard(id, item, outcome, method);
  }

  /** PRs this session itself referenced in its transcript (stat-cached per file revision). */
  sessionPrRefs(id: string, opts?: { latestOnly?: boolean }): Promise<PrRef[]> {
    return this.gitState.sessionPrRefs(id, opts);
  }

  /** Git roots of other sessions' repos (cached per cwd), for resolving foreign-repo PRs. */
  knownRepoRoots(excludeId: string): Promise<string[]> {
    return this.gitState.knownRepoRoots(excludeId);
  }

  /** Persists every debounced meta update immediately (used on quit so trailing edits are not lost). */
  async flushPendingPersists(): Promise<void> {
    await this.writePendingPersists('meta persist during shutdown failed');
    await this.deps.store.flushTranscriptIndices?.();
  }

  importChats(chats: ParsedChatImport[], options: { repairOnly?: boolean } = {}): Promise<{ imported: SessionMeta[]; skipped: number }> {
    return this.lifecycle.importChats(chats, options);
  }

  create(req: CreateSessionRequest): Promise<SessionMeta> {
    return this.lifecycle.create(req);
  }

  /** A bot's conversation, job session or review, which works in `reviewCopy`. It adds no folder to the sidebar and sends nothing yet. */
  createForBot(req: CreateSessionRequest, bot: BotSessionTag, reviewCopy?: string): Promise<SessionMeta> {
    return this.lifecycle.createForBot(req, bot, reviewCopy);
  }

  /** The bot decides when its sessions end; the generic session actions must not do it underneath. */
  private assertNotBotOwned(id: string): void {
    this.assertNoReview(id);
    const bot = this.get(id)?.bot;
    if (bot) throw new Error(bot.role === 'chat' ? 'Change this in the bot’s settings.' : 'A bot manages this session. Stop or drop its job instead.');
  }

  /** Nobody writes to a reviewer or changes it: it would no longer be the review that was started. */
  private assertNoReview(id: string): void {
    if (this.get(id)?.bot?.role === 'review') throw new Error('This is a review. It can be read here, and stopped where it was started.');
  }

  /** Stops a bot's session and files it away, or brings a conversation back. Its folder is the bot's to clean up. */
  async archiveForBot(id: string, archived = true): Promise<void> {
    if (!this.get(id)?.bot) throw new Error('Not a bot session');
    await this.withoutControlled(id, () => this.lifecycle.archiveUncontrolled(id, archived, false, false));
  }

  /** Follows a bot's new name and, when `runsOn` is given, its new harness or model, which only an idle conversation can change. */
  async reconfigureForBot(id: string, next: { name: string; runsOn?: { harness: HarnessId; model?: ModelRef } }): Promise<void> {
    const meta = this.get(id);
    if (meta?.bot?.role !== 'chat') throw new Error('Not a bot conversation');
    const { runsOn } = next;
    if (runsOn && meta.config.harness !== runsOn.harness) await this.harnessSwitch.switchOwned(id, runsOn.harness, runsOn.model ? { model: runsOn.model } : {});
    else if (runsOn) {
      await this.stop(id);
      const model = runsOn.model ?? this.settings().defaultModelByHarness[runsOn.harness];
      await this.lifecycle.patchUncontrolled(id, { config: { ...meta.config, model }, activeModel: model });
    }
    await this.lifecycle.patchUncontrolled(id, { title: next.name });
  }

  /** Removes a bot's conversation with its transcript. */
  async deleteForBot(id: string): Promise<void> {
    if (!this.get(id)?.bot) throw new Error('Not a bot session');
    await this.lifecycle.deleteUncontrolled(id, false);
  }

  /** Posts a card the host authored, whether or not a runtime is up. */
  postCard(id: string, card: Pick<Extract<TranscriptItem, { kind: 'info' }>, 'text' | 'mergeRequest' | 'botJob' | 'botSuggestion' | 'botDecision'>): string {
    const item: TranscriptItem = { id: shortId(card.mergeRequest ? 'merge_' : 'i_'), kind: 'info', ts: Date.now(), level: 'info', ...card };
    this.emit(id, { type: 'item.upsert', item });
    return item.id;
  }

  /** Desktop-owner entry point; reject invalid or stale selections before worktree/session effects. */
  createWithSharedSkill(req: CreateSessionRequest, resolve: SharedSkillResolver, expected?: string): Promise<SessionMeta> {
    return this.lifecycle.createWithSharedSkill(req, resolve, expected);
  }

  /** Host-only identity, allocated before worktree effects. The journal owns crash reconciliation;
   * an absent session after a crash is not permission to replay an uncertain creation. A worktree is
   * created only with every write confined to `confineTo`, the enrolled project. */
  createControlled(req: CreateSessionRequest, operationId: string, confineTo: string): Promise<SessionMeta> {
    return this.controlled.createControlled(req, operationId, confineTo);
  }

  delete(id: string, removeWt = false): Promise<void> {
    return this.lifecycle.delete(id, removeWt);
  }

  /**
   * Deletes several sessions as one operation — removing a project folder from the app takes its
   * whole session list with it. The list is pushed once, at the end, so the renderer sees a single
   * departure and picks one replacement selection instead of hopping through the doomed rows.
   */
  deleteMany(ids: string[]): Promise<number> {
    return this.lifecycle.deleteMany(ids);
  }

  patch(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    return this.lifecycle.patch(id, patch);
  }

  /**
   * Pins a session to the top of its folder; the first pin sits on top, later pins below it.
   * Pin state must not bump updatedAt: the unpinned section orders by it, and pinning or
   * reordering pins must not reshuffle the rest of the list.
   */
  setPinned(id: string, pinned: boolean): Promise<SessionMeta> {
    return this.lifecycle.setPinned(id, pinned);
  }

  /**
   * The session counted as viewed: clears "done · not viewed" and stamps the view for the activity
   * tray's Recent list. Like pinning, it must not bump updatedAt — viewing must not reorder rows.
   */
  markViewed(id: string): Promise<SessionMeta> {
    return this.lifecycle.markViewed(id);
  }

  /** Persists a pinned-section drag reorder: ids in display order get ascending pin stamps. */
  setPinOrder(ids: string[]): Promise<void> {
    return this.lifecycle.setPinOrder(ids);
  }

  /** Housekeeping must not stop a harness or acknowledge an unproven workspace writer. */
  canHousekeep(id: string): boolean {
    return this.lifecycle.canHousekeep(id);
  }

  assertNotHousekeeping(id: string): void {
    this.lifecycle.assertNotHousekeeping(id);
  }

  /** A reservation covers the async verification and removal. This path never uses legacy worktree
   * fallback cleanup. `prepare` returns whether it verified a worktree removal. */
  archiveForHousekeep(id: string, prepare: (assertIdle: () => void) => Promise<boolean>): Promise<boolean> {
    return this.lifecycle.archiveForHousekeep(id, prepare);
  }

  /** Archives a session; with `removeWt` it also deletes the worktree (the branch is kept so unarchive can restore it). */
  setArchived(id: string, archived: boolean, removeWt = false, forceWt = false): Promise<SessionMeta> {
    return this.lifecycle.setArchived(id, archived, removeWt, forceWt);
  }

  /**
   * Subagent runs recorded for a session, newest first. Detail never enters the parent transcript,
   * so the panel reads the run files instead; a missing session or directory is simply "none".
   */
  async subagentRuns(id: string): Promise<SubagentRunSummary[]> {
    const meta = this.get(id);
    if (!meta) return [];
    // The panel is often opened after a restart, when nothing is running: runs whose process is gone
    // are reported as interrupted instead of spinning forever.
    return listSubagentRuns(this.deps.store.sessionDir(id), meta.config.harness, { live: this.active.has(id) });
  }

  /** One subagent run with its transcript and per-call rows, or null when it is gone. */
  async subagentRun(id: string, runId: string): Promise<SubagentRun | null> {
    const meta = this.get(id);
    if (!meta) return null;
    return readSubagentRun(this.deps.store.sessionDir(id), meta.config.harness, runId, { live: this.active.has(id) });
  }

  /**
   * The subagent types a running session's engine can delegate to. Only a live process can name
   * them, so an idle session answers with none rather than starting one to ask.
   */
  async subagentTypes(id: string): Promise<AgentTypeInfo[]> {
    const adapter = this.active.get(id)?.adapter;
    if (!adapter?.listAgents) return [];
    return adapter.listAgents().catch(() => []);
  }

  /** Read only what the live Claude adapter has observed; never start a session to ask. */
  claudeSubscriptionWindows(id: string) {
    const adapter = this.active.get(id)?.adapter;
    return adapter?.id === 'claude' ? adapter.observedSubscriptionWindows?.() ?? [] : [];
  }

  /**
   * Stops or steers one subagent run through the live adapter's acknowledged per-run control.
   * It is not a user message: it must not reach the parent, appear in the transcript or start a
   * turn, so it never goes through `send`. Only harnesses with per-run control accept it — the
   * Claude SDK can interrupt a turn but not one child, so it must refuse rather than no-op.
   */
  async subagentCommand(id: string, runId: string, kind: 'stop' | 'steer', message?: string): Promise<{ ok: boolean; error?: string }> {
    return this.withoutControlled(id, () => this.subagentCommandUncontrolled(id, runId, kind, message));
  }

  private async subagentCommandUncontrolled(id: string, runId: string, kind: 'stop' | 'steer', message?: string): Promise<{ ok: boolean; error?: string }> {
    const meta = this.get(id);
    if (!meta) return { ok: false, error: 'Session not found' };
    if (!subagentSupport(meta.config.harness).control) return { ok: false, error: `Subagent stop/steer is not available for the ${meta.config.harness} harness` };
    if (!isValidRunId(runId)) return { ok: false, error: 'Invalid run id' };
    if (kind === 'steer' && !message?.trim()) return { ok: false, error: 'Message cannot be empty' };
    const active = this.active.get(id);
    if (!active) return { ok: false, error: 'Session is not running' };
    if (!active.adapter.controlSubagent) return { ok: false, error: `Subagent stop/steer is not available for the ${meta.config.harness} harness` };
    try {
      await active.adapter.controlSubagent(runId, kind, kind === 'steer' ? message!.trim() : undefined);
      // A stopped child can be parked on an approval card. Deny it here so the child settles, and so
      // no later "Allow for session" from a card nobody needs can grant the session anything.
      if (kind === 'stop') this.cancelApprovals(id, active, 'Subagent stopped', (request) => request.subagentRunId === runId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  transcript(id: string): Promise<TranscriptItem[]> {
    return this.transcriptSnapshot(id).then((snapshot) => snapshot.items);
  }

  housekeepTranscript(id: string): Promise<TranscriptItem[]> {
    return this.transcripts.housekeepTranscript(id);
  }

  /** The transcript plus the event-sequence floor its live overlay reflects. A reader that keeps
   *  the floor beside the snapshot and applies only later events can neither double the text the
   *  snapshot already has nor lose an event the snapshot missed. */
  transcriptSnapshot(id: string): Promise<{ items: TranscriptItem[]; seq: number }> {
    return this.transcripts.transcriptSnapshot(id);
  }

  /**
   * Serves one transcript page via the disposable byte-offset index without reading or decoding
   * historical items outside the requested window, while preserving live overlay and `seq` floor.
   */
  transcriptPage(
    id: string,
    request: { start?: unknown; end?: unknown; limit?: unknown; before?: unknown },
    whole = false
  ): Promise<TranscriptPage & { seq: number }> {
    return this.transcripts.transcriptPage(id, request, whole);
  }

  /** Every item before `before`, without its heavy content. */
  transcriptOutline(id: string, before: string): Promise<TranscriptItem[]> {
    return this.transcripts.transcriptOutline(id, before);
  }

  private compute?: { authorize(meta: SessionMeta): void; answer(session: string, card: string, allow: boolean): Promise<void> };
  bindCompute(binding: NonNullable<SessionManager['compute']>) {
    if (this.compute) throw Error('Compute already registered');
    this.compute = binding;
    return () => { if (this.compute === binding) this.compute = undefined; };
  }

  private buildContext(meta: SessionMeta, id: string, current = () => true, runtime?: () => ActiveSession): HarnessContext {
    const store = this.deps.store;
    const sessionDir = store.sessionDir(id);
    // A runtime always reads the live session: a permission mode tightened after start must still
    // govern the approvals it raises while it shuts down.
    const session = () => this.get(id) ?? meta;
    const readCachedCodex = this.deps.cachedCodexModels;
    const conversationOnly = meta.bot?.role === 'chat';
    const authorizeCompute = computeJob(meta) !== undefined ? () => {
      const live = this.get(id);
      if (!this.compute || !live || !['claude', 'pi'].includes(live.config.harness) || live.config.permissionMode !== 'ask') throw Error('Restricted compute unavailable');
      this.compute.authorize(live);
    } : undefined;
    authorizeCompute?.();
    const review = meta.bot?.role === 'review' ? this.deps.bots?.review?.(meta) : undefined;
    if (meta.bot?.role === 'review' && !review) throw new Error('This review is over.');
    // No other adapter knows the gate.
    if (review && !canReview(meta.config.harness)) throw new Error('This harness can’t keep a reviewer inside its copy.');
    return {
      sessionId: id,
      session,
      settings: () => this.settings(),
      runtime: this.deps.runtime,
      sessionDir,
      tempDir: sessionTempDir(sessionDir),
      // A session saved before its harness's tiers were enforced may carry one it does not offer;
      // the adapter runs the closest stricter tier, never a looser one.
      permissionMode: () => conversationOnly || review ? 'plan' : closestPermissionMode(session().config.harness, session().config.permissionMode),
      ...(conversationOnly ? { conversationOnly } : {}),
      ...(authorizeCompute ? { authorizeCompute } : {}),
      ...(meta.bot?.role === 'job' ? { reportsToBot: true } : {}),
      ...(review ? { review } : {}),
      ...(!review && (this.deps.appInstructions || meta.bot) ? {
        appInstructions: async () => [await this.deps.appInstructions?.(session().config.harness), this.deps.bots?.instructions(session())].filter(Boolean).join('\n\n') || undefined
      } : {}),
      ...(readCachedCodex ? { cachedCodexModels: () => readCachedCodex() } : {}),
      effort: () => {
        const m = session();
        // An explicit omission must not borrow the preference retained for effort-capable models.
        // A later deliberate effort switch still wins, as it does for an explicit level.
        if (m.activeEffort) return m.activeEffort;
        if (m.config.effort === null) return undefined;
        return m.config.effort ?? this.settings().defaultEffort;
      },
      getApiKey: (providerId) => this.deps.getSecret(providerId),
      mcpServers: async () => {
        const available = () => current() && runtime?.()?.tearingDown !== true;
        if (!available()) throw new Error('Session runtime is no longer current');
        const m = session();
        if (review) return [];
        // A conversation gets the bot's own tools and nothing that could reach a project around them.
        if (conversationOnly) return await this.deps.bots?.tools(id, available) ?? [];
        const servers = await resolveForSession(
          { settings: this.settings(), cwd: m.cwd, projectRoot: m.config.projectRoot, harness: m.config.harness, branch: m.worktreeBranch, sessionId: id, readOnly: m.config.permissionMode === 'plan', fullAuto: m.config.permissionMode === 'full-auto' },
          {
            getSecret: this.deps.getSecret,
            sharedGitnexus: this.deps.sharedGitnexus,
            gitnexusProxyPath: this.deps.gitnexusProxyPath,
            mergeServerPath: this.deps.mergeServerPath,
            mergeEndpoint: () => this.transcripts.openMergeEndpoint(id, available),
            memoryServerPath: this.deps.memoryServerPath,
            memoryUserData: this.deps.memoryUserData,
            memoryGateway: (sessionId) => available() ? this.deps.memoryGateway?.(sessionId) ?? null : null,
            ...(this.deps.hubServers ? { hubServers: this.deps.hubServers } : {}),
            log: (level, message) => this.deps.log(level, `[${id}] ${message}`)
          }
        );
        if (!available()) throw new Error('Session runtime is no longer current');
        // A job's bot asks for the merge, in its own conversation.
        return m.bot ? [...await this.deps.bots?.tools(id, available) ?? [], ...servers.filter(({ def }) => def.id !== 'vocs-merge')] : servers;
      },
      ownedMcpIds: () => builtinServerIds(),
      emit: (event) => { if (current()) this.emit(id, event, runtime?.()); },
      requestApproval: (draft) => current() ? this.requestApproval(id, draft) : Promise.resolve({ optionId: 'deny', note: 'Session runtime is no longer current' }),
      updateRef: (patch: Partial<HarnessRef>) => {
        if (!current()) return;
        const m = this.get(id);
        if (!m) return;
        m.harnessRef = { ...m.harnessRef, ...patch };
        this.schedulePersist(m);
      },
      updateMeta: (patch) => {
        if (!current()) return;
        const m = this.get(id);
        if (!m) return;
        if (runtime?.()?.sharedSkillTurn) {
          const { title: _title, statusDetail: _detail, ...safe } = patch;
          patch = safe;
        }
        // What waits for a bot's session waits here, and a conversation's harness has nothing to add to that.
        if (meta.bot && 'queued' in patch) patch = { ...patch, queued: (conversationOnly ? 0 : patch.queued ?? 0) + this.dispatch.heldCount(id) };
        Object.assign(m, patch);
        // A harness may discover its actual model only after startup. Refresh the analytics
        // snapshot immediately so tool calls before the first usage update are not unattributed.
        if ('activeModel' in patch) this.deps.analytics.touchSession(m);
        // The harness just reported the commands it accepts: `/goal` may have changed hands.
        if ('harnessCommands' in patch) {
          void this.applyGoalDriver(m, current)
            .then((changed) => {
              if (!changed) return;
              this.schedulePersist(m);
              this.pushSessions();
            })
            .catch((e) => this.deps.log('warn', `[${id}] goal driver update failed: ${errorMessage(e)}`));
        }
        this.schedulePersist(m);
        this.pushSessionsSoon();
      },
      // Adapter diagnostics may include reflected provider input. Normal turn telemetry remains.
      log: (level, message) => {
        if (!runtime?.()?.sharedSkillTurn) this.deps.log(level, `[${id}] ${message}`);
      },
      readJson: (name) => readJson(path.join(sessionDir, name), null),
      writeJson: (name, data) => current() ? writeJson(path.join(sessionDir, name), data) : Promise.resolve()
    };
  }

  private async ensureActive(id: string, beforeStart?: () => void): Promise<ActiveSession> {
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    const existing = this.active.get(id);
    if (existing) {
      if (existing.tearingDown || existing.uncertain) throw new Error('Session runtime is stopping or uncertain');
      if (existing.starting) await existing.starting;
      return existing;
    }
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    assertRunnableHarness(meta.config.harness);
    // The previous run's advertised commands say nothing about this one: the harness re-reports them
    // once it starts. Recompute the driver before the first send, so a `/goal` opening a resumed
    // session is not handed to a command this harness no longer has.
    if (meta.harnessCommands?.length) {
      meta.harnessCommands = undefined;
      await this.applyGoalDriver(meta);
      this.schedulePersist(meta);
    }
    beforeStart?.(); // Stop may have won while restoring the last advertised commands above.
    meta.fastModeStatus = { state: meta.config.fastMode ? 'requested' : 'off' };
    const seq = (this.runtimeSeq.get(id) ?? 0) + 1;
    this.runtimeSeq.set(id, seq);
    // A runtime keeps recording its own events and writes while it disposes (its interrupted turn,
    // final usage, history), and is fenced only once a newer runtime supersedes it.
    const current = () => this.runtimeSeq.get(id) === seq && !this.controlled.isFenced(active);
    const live = () => current() && !active.tearingDown;
    const ctx = this.buildContext(meta, id, current, () => active);
    // Every adapter call runs as this session, so whatever the harness spawns (its CLI, MCP servers,
    // tool shells) is attributed to it in the Processes panel.
    const adapter = ownedAdapter(createAdapter(meta.config.harness, ctx), { sessionId: id });
    const active: ActiveSession = {
      adapter,
      ...(meta.bot && meta.bot.role !== 'review' ? { botRevision: this.deps.bots?.revision(meta) } : {}),
      startupDispatched: false,
      tearingDown: false,
      uncertain: false,
      disposal: null,
      nativeChildren: new Map(),
      ongoingBySource: new Map(),
      deferredTurnNotice: null,
      deferredGoalContinuation: null,
      ongoingSettleTimer: null,
      approvals: new Map(),
      liveItems: new Map(),
      transcriptPrefixBytes: this.deps.store.transcriptPrefixBytes(id),
      toolModels: new Map(),
      dirty: new Set(),
      lastAssistantText: '',
      starting: null,
      models: null,
      autoCompactionThreshold: undefined,
      autoCompactionLatched: false,
      autoCompactionRetryAt: 0,
      autoCompactionRetryTimer: null,
      compactionInFlight: null,
      autoCompactionWindow: undefined,
      goalContinuationTimer: null,
      pendingGoalKickoff: null,
      checkpoints: new Map(),
      checkpointTimer: null
    };
    this.active.set(id, active);
    this.controlled.attachRuntime(id, active);
    this.gitState.cancel(id);
    meta.status = 'starting';
    meta.statusDetail = `Starting ${HARNESS_BY_ID[meta.config.harness].name}…`;
    this.pushSessions();
    const resume = describeResume(meta.harnessRef);
    this.deps.log('info', `[${id}] starting ${meta.config.harness} (model=${describeModel(meta.activeModel)} permissions=${meta.config.permissionMode} cwd=${meta.cwd}${resume ? ` resume=${resume}` : ''})`);
    const t0 = Date.now();
    const start = async () => {
      if (!live()) throw new Error('Session stopped before its runtime could start.');
      await ensureSessionTempDir(this.deps.store.sessionDir(id));
      if (!live()) throw new Error('Session stopped before its runtime could start.');
      active.startupDispatched = true;
      // A controlled turn's grant can be revoked or narrowed while the runtime is being prepared.
      this.controlled.assertStartAllowed(id, active);
      await adapter.start();
    };
    active.starting = start()
      .then(() => {
        active.starting = null;
        this.deps.log('info', `[${id}] ${meta.config.harness} started in ${Date.now() - t0}ms`);
        // Stop does not wait for startup. A start that completed after it must not leave its
        // process running, so dispose again.
        if (active.tearingDown) {
          void Promise.resolve().then(() => adapter.dispose()).catch((e) => this.deps.log('warn', `[${id}] dispose after a start that outlived Stop failed: ${errorMessage(e)}`));
          return;
        }
        const m = this.get(id);
        if (live() && m && m.status === 'starting') {
          m.status = 'idle';
          m.statusDetail = undefined;
          this.pushSessions();
        }
      })
      .catch((e) => {
        active.starting = null;
        if (this.active.get(id) !== active) throw e;
        if (e instanceof ControlledStartRefused) {
          // Nothing started and nothing is wrong with the session or its harness: release the
          // unstarted runtime and leave the session as the owner had it. The controller's receipt
          // records the refusal.
          this.deps.log('info', `[${id}] controlled start refused: ${e.message}`);
          this.disposeRuntime(id, active, 'idle').catch((de) => this.deps.log('warn', `[${id}] dispose after refused start: ${errorMessage(de)}`));
          throw e;
        }
        // The transcript card below is what the user sees; this line is what a bug report needs.
        this.deps.log('error', `[${id}] ${meta.config.harness} failed to start after ${Date.now() - t0}ms: ${e instanceof Error ? e.stack ?? e.message : errorMessage(e)}`);
        // Start failed after spawn: dispose the adapter so no harness child process is orphaned
        // (pi/acp start() have no self-cleaning handshake either).
        const disposal = this.disposeRuntime(id, active, 'error');
        disposal.catch((de) => this.deps.log('warn', `[${id}] dispose after failed start: ${errorMessage(de)}`));
        const m = this.get(id);
        if (m) {
          m.status = 'error';
          m.lastError = errorMessage(e);
          m.statusDetail = m.lastError;
          this.schedulePersist(m);
          this.pushSessions();
        }
        this.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'error', text: `Failed to start harness: ${errorMessage(e)}` } });
        throw e;
      });
    await active.starting;
    return active;
  }

  sendComputeTurn(id: string, text: string, machine: string): Promise<void> {
    if (this.get(id)?.bot?.role !== 'chat') throw Error('Open the bot conversation first.');
    return this.dispatch.sendAs(id, { text }, 'user', text, undefined, machine);
  }

  send(id: string, input: UserInput): Promise<void> {
    return this.dispatch.send(id, input);
  }

  /** Explicit desktop-owner invocation. Reserve the turn before any filesystem wait. */
  sendSharedSkill(id: string, text: string, resolve: SharedSkillResolver, expected?: string): Promise<void> {
    return this.dispatch.sendSharedSkill(id, text, resolve, expected);
  }

  private assertNotSwitchingHarness(id: string): void {
    this.harnessSwitch.assertNotSwitching(id);
  }

  private assertNotControlled(id: string): void {
    this.assertNotHousekeeping(id);
    this.assertNotSwitchingHarness(id);
    if (this.controlled.has(id)) throw new Error('Session is busy with a controlled turn');
    if (this.dispatch.hasSharedSkillAdmission(id)) throw new Error('A Shared skill is being sent in this session.');
  }

  /** Covers awaits before ordinary sends and destructive/configuration edits as well as dispatch. */
  private async withoutControlled<T>(id: string, operation: () => Promise<T>): Promise<T> {
    this.assertNotControlled(id);
    if (this.antigravityModeUpdates.has(id)) throw new Error('Wait for the Antigravity permission update to finish.');
    return this.withConfigDispatch(id, operation);
  }

  private async withConfigDispatch<T>(id: string, operation: () => Promise<T>): Promise<T> {
    this.configDispatches.set(id, (this.configDispatches.get(id) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const count = (this.configDispatches.get(id) ?? 1) - 1;
      if (count) this.configDispatches.set(id, count);
      else {
        this.configDispatches.delete(id);
        // Its turn may have come and gone, or never started.
        this.dispatch.releaseHeld(id);
      }
    }
  }

  /** Internal desktop boundary, not a generic IPC method. Each admission gets a fresh runtime:
   * the normalized protocol has a running transition and terminal turn item, not a provider turn
   * ID on every delta. Reusing an earlier runtime would misattribute its late terminal events. */
  runControlled(
    id: string,
    input: { text: string },
    control: { operationId: string; inputId: string; beforeStart: () => Promise<void>; startAllowed: () => void; beforeDispatch: () => Promise<void> }
  ): Promise<ControlledTurnResult> {
    return this.controlled.runControlled(id, input, control);
  }

  /** Never interrupts a later desktop turn, even while this operation's result is being saved. */
  interruptControlled(id: string, operationId: string): Promise<void> {
    return this.controlled.interruptControlled(id, operationId);
  }

  routineState(id: string, source: 'routine' | 'bot' = 'routine'): RoutineSessionState {
    return this.dispatch.routineState(id, source);
  }

  /** Whether what blocks it is over by itself in a moment: compaction, an operation under way, a runtime going away. */
  isPassing(id: string): boolean {
    return this.dispatch.isPassing(id);
  }

  deliverRoutine(id: string, routine: Pick<Routine, 'id' | 'name' | 'prompt'>, mode: 'now' | 'queue', delivery?: RoutineDelivery): Promise<void> {
    return this.dispatch.deliverRoutine(id, routine, mode, delivery);
  }

  /** A turn a bot authored, admitted like a routine: never spliced into a turn or an approval. */
  deliverBot(id: string, text: string, bot: NonNullable<Extract<TranscriptItem, { kind: 'user' }>['bot']>, mode: 'now' | 'queue', delivery?: HostDelivery): Promise<void> {
    return this.dispatch.deliverBot(id, text, bot, mode, delivery);
  }

  /** Replaces a sent prompt only when its adapter can restore a durable pre-message checkpoint. */
  editAndResend(id: string, userItemId: string, input: UserInput): Promise<TranscriptItem[]> {
    return this.dispatch.editAndResend(id, userItemId, input);
  }

  /** Opening-prompt naming is best-effort. Turn-end refreshes use only the configured utility model. */
  private scheduleLlmTitle(id: string, source: { prompt: string } | { turnReply: string }): void {
    const meta = this.get(id);
    if (!meta || meta.archived || meta.titleIsAutomatic === false) return;
    const { utilityModel, providers } = this.settings();
    const currentTitle = meta.title;
    const turnReply = 'turnReply' in source ? source.turnReply : undefined;
    let candidates = providers;
    if (turnReply !== undefined) {
      if (!utilityModel || (!meta.titleIsAutomatic && !isPlaceholderTitle(meta))) return;
      candidates = providers.filter((p) => p.id === utilityModel.provider);
    } else {
      const attempts = this.titleAttempts.get(id) ?? 0;
      if (attempts >= MAX_TITLE_ATTEMPTS || this.titleInFlight.has(id)) return;
      this.titleAttempts.set(id, attempts + 1);
    }
    const request = Symbol();
    this.titleInFlight.set(id, request);
    const prompt = 'prompt' in source ? source.prompt : currentTitle;
    void generateSessionTitle(prompt, candidates, this.deps.getSecret, utilityModel ?? meta.activeModel, this.deps.log, id, turnReply)
      .then((title) => {
        if (!title || this.titleInFlight.get(id) !== request) return;
        const current = this.get(id);
        if (!current || current.archived || current.titleIsAutomatic === false || current.title !== currentTitle) return;
        if (title === currentTitle && current.titleIsAutomatic && !current.titleIsPlaceholder) return;
        current.title = title;
        current.titleIsPlaceholder = undefined;
        current.titleIsAutomatic = true;
        this.schedulePersist(current);
        this.pushSessions();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.titleInFlight.get(id) === request) this.titleInFlight.delete(id);
      });
  }

  /** Denies pending approvals (every one, or those `which` selects) and records each on its card. */
  private cancelApprovals(id: string, active: ActiveSession, note: string, which?: (request: ApprovalRequest) => boolean): void {
    const selected = [...active.approvals].filter(([reqId]) => {
      if (!which) return true;
      const item = active.liveItems.get(reqId);
      return item?.kind === 'approval' && which(item.request);
    });
    if (!selected.length) return;
    this.deps.log('info', `[${id}] denying ${selected.length} pending approval(s): ${note}`);
    for (const [reqId, d] of selected) {
      const decision: ApprovalDecision = { optionId: 'deny', note };
      active.approvals.delete(reqId);
      d.resolve(decision);
      const item = active.liveItems.get(reqId);
      if (item && item.kind === 'approval') {
        item.decision = decision;
        item.decidedAt = Date.now();
        this.emit(id, { type: 'item.upsert', item: { ...item } });
      }
      this.emit(id, { type: 'approval.resolved', requestId: reqId, decision });
    }
    this.restoreStatusAfterApprovals(id, active);
  }

  private restoreStatusAfterApprovals(id: string, active: ActiveSession): void {
    // A retiring runtime can settle its approvals after a replacement has started.
    const current = this.active.get(id);
    if ((current && current !== active) || active.approvals.size || this.get(id)?.status !== 'awaiting') return;
    const status = active.adapter.busy || active.turnPending ? 'running' : 'idle';
    this.emit(id, { type: 'status', status });
  }

  private disposeRuntime(id: string, active: ActiveSession, status: 'idle' | 'stopped' | 'error' = 'stopped'): Promise<void> {
    // A late dispose from a retired runtime must never revoke its replacement's capability.
    if (this.active.get(id) === active) {
      this.transcripts.revokeMergeGateway(id);
      this.deps.bots?.release(id);
      this.deps.revokeMemoryGateway?.(id);
    }
    return this.retireOrdinary(id, active, status === 'idle');
  }

  /**
   * Teardown: the session is released at once (a new send starts a new runtime), live items are
   * saved, disposal errors are logged, and nothing waits unboundedly: neither a pending startup nor
   * a hung dispose. `explicit` is a user Stop (the status returns to idle); otherwise the harness ended itself and
   * its own status stays.
   */
  private retireOrdinary(id: string, active: ActiveSession, explicit: boolean): Promise<void> {
    if (active.disposal) return active.disposal;
    active.tearingDown = true;
    if (active.autoCompactionRetryTimer) clearTimeout(active.autoCompactionRetryTimer);
    if (active.goalContinuationTimer) clearTimeout(active.goalContinuationTimer);
    if (active.ongoingSettleTimer) clearTimeout(active.ongoingSettleTimer);
    active.ongoingSettleTimer = null;
    active.pendingGoalKickoff = null;
    active.deferredTurnNotice = null;
    active.deferredGoalContinuation = null;
    active.ongoingBySource?.clear();
    const metaClearing = this.get(id);
    if (metaClearing && this.active.get(id) === active) metaClearing.ongoing = this.builderItems.get(id);
    if (this.active.get(id) === active) {
      this.active.delete(id);
      this.dropLease(id, 'dispose');
      // This runtime's adapter queue will not survive disposal.
      this.dispatch.reportRoutineIdle(id);
    }
    const retiring = this.retiring.get(id) ?? new Set<ActiveSession>();
    retiring.add(active);
    this.retiring.set(id, retiring);
    const operation = Promise.resolve().then(async () => {
      // Install the disposal promise before notifying observers, which may themselves request stop.
      this.cancelApprovals(id, active, 'Session stopped');
      await this.stream.flushLive(id, active, true).catch((e) => this.deps.log('warn', `[${id}] live flush on stop failed: ${errorMessage(e)}`));
      const settled = Promise.resolve()
        .then(() => active.adapter.dispose())
        .then(() => {
          const writers = active.adapter.workspaceWriterState?.();
          const quiescent = writers === undefined || writers === 'quiescent';
          if (!quiescent) {
            active.disposalFailed = true;
            this.unprovenDisposals.add(id);
          }
        }, (e) => {
          active.disposalFailed = true;
          this.unprovenDisposals.add(id);
          this.deps.log('warn', `[${id}] dispose failed: ${errorMessage(e)}`);
        })
        .finally(() => {
          retiring.delete(active);
          if (!retiring.size && this.retiring.get(id) === retiring) this.retiring.delete(id);
        });
      let timer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        settled.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.deps.disposeWaitMs ?? ORDINARY_DISPOSE_WAIT_MS); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (!finished) this.deps.log('warn', `[${id}] ${active.adapter.id} is still shutting down after ${this.deps.disposeWaitMs ?? ORDINARY_DISPOSE_WAIT_MS}ms; the session is available again`);
      const meta = this.get(id);
      if (meta && explicit) {
        // Stopping the harness does not change the branch's git state either.
        if (meta.status !== 'pr' && meta.status !== 'merged') {
          meta.status = 'idle';
          meta.statusDetail = undefined;
        }
        meta.queued = 0;
        await this.controlled.trackWrite(id, Promise.resolve(this.deps.store.upsert(meta))).catch((e) => this.deps.log('warn', `[${id}] meta persist on stop failed: ${errorMessage(e)}`));
      }
      this.pushSessions();
      if (!this.active.has(id) && !this.retiring.get(id)?.size) {
        this.transcripts.scheduleCompaction(id, 'idle');
        void this.lifecycle.cleanSessionTemp(id, true);
      }
    }).finally(() => {
      active.disposal = null;
    });
    active.disposal = operation;
    return operation;
  }

  async interrupt(id: string): Promise<void> {
    this.assertNotSwitchingHarness(id);
    this.haltsBot(id);
    this.dispatch.cancelSharedSkill(id);
    const controlled = this.controlled.get(id);
    if (controlled) {
      if (!controlled.terminal) await this.interruptControlled(id, controlled.operationId);
      return;
    }
    const active = this.active.get(id);
    if (!active) return;
    return this.withConfigDispatch(id, async () => {
      this.deps.log('info', `[${id}] interrupt requested`);
      this.cancelApprovals(id, active, 'Interrupted');
      this.compaction.turnEnded(active, 'interrupted');
      await active.adapter.interrupt();
    });
  }

  private haltsBot(id: string): void {
    const meta = this.get(id);
    if (meta?.bot) this.deps.bots?.halted(meta);
  }

  /** User Stop (also Archive, Delete and Move): never fails or wedges an ordinary session. */
  async stop(id: string): Promise<void> {
    this.assertNotSwitchingHarness(id);
    this.haltsBot(id);
    return this.withConfigDispatch(id, async () => {
      // An explicit Stop acknowledges earlier failed disposals when nothing is still retiring.
      if (!this.retiring.get(id)?.size) this.unprovenDisposals.delete(id);
      this.controlled.cancel(id);
      this.dispatch.dropHeld(id);
      await this.stopOrdinary(id);
    });
  }

  private async stopOrdinary(id: string): Promise<void> {
    this.dispatch.cancelSharedSkill(id);
    this.controlled.cancelAndAbort(id);
    const active = this.active.get(id);
    if (!active) return;
    this.deps.log('info', `[${id}] stopping ${active.adapter.id}${active.adapter.busy ? ' (turn in progress)' : ''}`);
    await this.disposeRuntime(id, active, 'idle');
  }

  /** App quit. Never rejects, so the caller still flushes persistence and analytics afterwards. */
  async stopAll(): Promise<void> {
    // A session that goes idle lets the next message through, which would start a new harness now. Bots keep
    // what never reached them, and hear of it when the app is back.
    this.dispatch.clearAllHeld();
    const ids = [...new Set([...this.active.keys(), ...this.controlled.ids(), ...this.dispatch.sharedSkillIds()])];
    if (ids.length) this.deps.log('info', `stopping ${ids.length} running session(s)`);
    const results = await Promise.allSettled(ids.map((id) => this.stopOrdinary(id)));

    results.forEach((result, index) => {
      if (result.status === 'rejected') this.deps.log('warn', `[${ids[index]}] stop during shutdown failed: ${errorMessage(result.reason)}`);
    });
  }

  /**
   * Re-sends each running session's cached model list so a capability override applies without
   * restarting the harness. Cheap: no harness round-trip, only the overrides are re-evaluated.
   */
  republishModels(): void {
    for (const [id, active] of this.active) if (active.models) this.emit(id, { type: 'models', models: active.models });
  }

  async setModel(id: string, model: ModelRef): Promise<SessionMeta> {
    this.assertNotControlled(id);
    this.assertNotBotOwned(id);
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    if (meta.config.fastMode && !fastModeSupport(meta.config.harness, model, this.settings().providers).supported) {
      throw new Error('Turn off Fast mode before switching to this model.');
    }
    if (this.configDispatches.has(id)) throw new Error('Wait for the current message to be accepted before switching models.');
    const active = this.active.get(id);
    this.fastModeUpdates.add(id);
    try {
      // Do not publish or persist the requested model until the harness accepts the switch.
      if (active) await active.adapter.setModel(model);
      if (this.get(id) !== meta || this.active.get(id) !== active) throw new Error('Session runtime changed during the model update.');
      this.deps.log('info', `[${id}] model ${describeModel(meta.activeModel)} → ${describeModel(model)}${active ? '' : ' (applies at next start)'}`);
      meta.config.model = model;
      meta.activeModel = model;
      this.deps.analytics.touchSession(meta);
      await this.deps.store.upsert(meta);
      this.pushSessions();
      return meta;
    } finally {
      this.fastModeUpdates.delete(id);
    }
  }

  async setEffort(id: string, effort: EffortLevel): Promise<SessionMeta> {
    this.assertNoReview(id);
    return this.withoutControlled(id, () => this.setEffortUncontrolled(id, effort));
  }

  private async setEffortUncontrolled(id: string, effort: EffortLevel): Promise<SessionMeta> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    this.deps.log('info', `[${id}] effort ${meta.activeEffort ?? 'default'} → ${effort}`);
    meta.config.effort = effort;
    meta.activeEffort = effort;
    const active = this.active.get(id);
    if (active) await active.adapter.setEffort(effort);
    await this.deps.store.upsert(meta);
    this.pushSessions();
    return meta;
  }

  async setFastMode(id: string, enabled: boolean): Promise<SessionMeta> {
    this.assertNoReview(id);
    this.assertNotControlled(id);
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (typeof enabled !== 'boolean') throw new Error('Fast mode must be a boolean');
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    const active = this.active.get(id);
    const activity = this.activity(id);
    if (this.configDispatches.has(id) || active?.starting || activity.turn || activity.tools || activity.nativeChildren || activity.approvals || activity.compacting || activity.queued || activity.tearingDown || activity.uncertain) {
      throw new Error('Wait for the session to be idle before changing Fast mode.');
    }
    if (enabled) {
      const support = fastModeSupport(meta.config.harness, meta.activeModel ?? meta.config.model, this.settings().providers);
      if (!support.supported || meta.config.codexModelProvider) throw new Error(support.reason ?? 'Fast mode is not supported by this custom Codex provider.');
      if (active && !active.adapter.setFastMode) throw new Error('This runtime cannot change Fast mode.');
    }
    const previous = meta.config.fastMode;
    const status = meta.fastModeStatus;
    this.fastModeUpdates.add(id);
    let applied = false;
    try {
      if (active?.adapter.setFastMode) {
        await active.adapter.setFastMode(enabled);
        applied = true;
      }
      if (this.get(id) !== meta || this.active.get(id) !== active) throw new Error('Session runtime changed during the Fast mode update.');
      meta.config.fastMode = enabled;
      if (!active || meta.fastModeStatus === status) meta.fastModeStatus = { state: enabled ? 'requested' : 'off' };
      await this.deps.store.upsert(meta);
      this.deps.log('info', `[${id}] Fast mode ${enabled ? 'requested' : 'off'}`);
      this.pushSessions();
      return meta;
    } catch (error) {
      meta.config.fastMode = previous;
      if (applied && this.active.get(id) === active) {
        try {
          await active!.adapter.setFastMode!(previous === true);
        } catch {
          // If rollback cannot prove the old billing preference, stop rather than send another turn.
          await this.stopOrdinary(id);
        }
      }
      // Re-applying the old preference is not evidence that its old tier is active again.
      meta.fastModeStatus = applied ? { state: previous ? 'requested' : 'off' } : status;
      if (this.get(id) === meta) await this.deps.store.upsert(meta).catch(() => undefined);
      this.pushSessions();
      throw error;
    } finally {
      this.fastModeUpdates.delete(id);
    }
  }

  async setPermissionMode(id: string, mode: PermissionMode): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.withoutControlled(id, () => this.setPermissionUncontrolled(id, mode));
  }

  private async setPermissionUncontrolled(id: string, mode: PermissionMode): Promise<SessionMeta> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    assertPermissionModeOffered(meta.config.harness, mode);
    const antigravity = meta.config.harness === 'antigravity';
    const active = this.active.get(id);
    if (antigravity) {
      if ((this.configDispatches.get(id) ?? 0) > 1 || active?.starting || active?.turnPending || active?.adapter.busy || meta.queued) {
        throw new Error('Wait for the current Antigravity activity before changing permissions.');
      }
      this.antigravityModeUpdates.add(id);
    }
    const apply = async () => {
      if (active && (this.active.get(id) !== active || active.tearingDown)) throw new Error('Session runtime changed before permission update.');
      // Permission changes are the one setting worth an audit trail: they decide what runs unasked.
      if (antigravity) {
        await active?.adapter.setPermissionMode(mode);
        if (this.get(id) !== meta || this.active.get(id) !== active || active?.tearingDown) {
          throw new Error('Session runtime changed before permission update.');
        }
      }
      this.deps.log('info', `[${id}] permission mode ${meta.config.permissionMode} → ${mode}`);
      meta.config.permissionMode = mode;
      if (mode === 'plan') {
        this.deps.restrictMemoryGateway?.(id);
        this.leases.downgradeToRead(id);
      }
      if (!antigravity) await active?.adapter.setPermissionMode(mode);
      await this.deps.store.upsert(meta);
    };
    try {
      await apply();
    } finally {
      if (antigravity) this.antigravityModeUpdates.delete(id);
    }
    this.pushSessions();
    this.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'info', text: `Permission mode set to ${mode}.` } });
    return meta;
  }

  compact(id: string): Promise<{ ok: boolean; detail?: string }> {
    return this.compaction.compact(id);
  }

  async clearTranscript(id: string): Promise<void> {
    return this.withoutControlled(id, () => this.transcripts.clearUncontrolled(id));
  }

  async respondApproval(sessionId: string, requestId: string, response: ApprovalResponse): Promise<void> {
    const meta = this.get(sessionId);
    if (meta && computeJob(meta) !== undefined) {
      if (!this.compute || !['allow', 'deny'].includes(response.optionId) || response.updatedInput) throw Error('Unavailable compute decision');
      return this.compute.answer(sessionId, requestId, response.optionId === 'allow');
    }
    return this.settleApproval(sessionId, requestId, response);
  }

  /** Only the durable host decision winner may consume this exact live card. */
  async settleComputeApproval(sessionId: string, request: ApprovalRequest, allow: boolean) {
    const active = this.active.get(sessionId);
    const item = active?.liveItems.get(request.id);
    const meta = this.get(sessionId);
    if (!meta || computeJob(meta) === undefined || !this.compute || !active?.approvals.has(request.id) ||
        item?.kind !== 'approval' || item.request !== request) throw Error('Stale compute decision');
    this.compute.authorize(meta);
    return this.settleApproval(sessionId, request.id, { optionId: allow ? 'allow' : 'deny' });
  }

  private async settleApproval(sessionId: string, requestId: string, response: ApprovalResponse): Promise<void> {
    const active = this.active.get(sessionId);
    const d = active?.approvals.get(requestId);
    if (!active || !d) {
      // A stale card (the harness moved on, or the session stopped) is not an error, but it is worth knowing.
      this.deps.log('debug', `[${sessionId}] approval ${requestId} answered "${response.optionId}" but is no longer pending`);
      // Pictures are never taken and then lost: the card keeps them and says why.
      if (response.images?.length) throw new Error('This question is no longer waiting for an answer, so the images were not sent.');
      return;
    }
    const item = active.liveItems.get(requestId);
    // A rejected response must leave both the pending dialog and its editable audit card intact.
    if (item?.kind === 'approval') validateQuestionResponse(item.request, response);
    const { images: attached, ...answer } = response;
    // Clearing the transcript can take the card away while its question still waits.
    if (attached?.length && item?.kind !== 'approval') throw new Error('The question card is gone, so the images were not sent.');
    const decision: ApprovalDecision = answer;
    // Skipping sends no pictures. Without any, answering stays synchronous: nothing can settle the request in between.
    if (attached?.length && item?.kind === 'approval' && isAccepted(item.request, response)) {
      const images = await retainAnswerImages(this.deps.store.sessionDir(sessionId), attached);
      if (active.approvals.get(requestId) !== d) {
        await removeFiles(images);
        throw new Error('The question was already answered or withdrawn.');
      }
      decision.images = images;
    }
    active.approvals.delete(requestId);
    d.resolve(decision);
    // Audit trail for what the user allowed the agent to do; the command itself is on the transcript card.
    this.deps.log('info', `[${sessionId}] approval ${requestId} → ${decision.optionId}${decision.images ? `, ${decision.images.length} image(s)` : ''}${!active.sharedSkillTurn && item?.kind === 'approval' ? ` (${item.request.title.slice(0, 120)})` : ''}`);
    if (item && item.kind === 'approval') {
      item.decision = decision;
      item.decidedAt = Date.now();
      this.emit(sessionId, { type: 'item.upsert', item: { ...item } });
    }
    this.restoreStatusAfterApprovals(sessionId, active);
    this.emit(sessionId, { type: 'approval.resolved', requestId, decision });
  }

  private requestApproval(sessionId: string, draft: ApprovalDraft): Promise<ApprovalDecision> {
    const active = this.active.get(sessionId);
    const meta = this.get(sessionId);
    if (!active || !meta || active.tearingDown) return Promise.resolve({ optionId: 'deny', note: 'Session gone' });
    const request: ApprovalRequest = { ...draft, id: shortId('ap_'), sessionId, harness: meta.config.harness, createdAt: Date.now() };
    const d = deferred<ApprovalDecision>();
    active.approvals.set(request.id, d);
    this.deps.log('info', `[${sessionId}] approval ${request.id} requested (${meta.config.permissionMode})${active.sharedSkillTurn ? '' : `: ${request.title.slice(0, 120)}`}`);
    meta.status = 'awaiting';
    meta.statusDetail = request.title;
    this.emit(sessionId, { type: 'item.upsert', item: { id: request.id, kind: 'approval', ts: Date.now(), request } });
    this.emit(sessionId, { type: 'approval.request', request });
    this.pushSessions();
    const question = request.kind === 'question';
    // Only the user can answer it, so it opens the session; but it is their bot that needs them.
    const bot = meta.bot?.role === 'job' ? this.deps.bots?.nameOf(meta) : undefined;
    const what = request.command ?? request.title;
    this.deps.notify(sessionId, `${bot ?? meta.title}: ${question ? 'question asked' : 'approval needed'}`, bot ? `${meta.title} · ${what}` : what, question ? 'question' : 'approval');
    return d.promise;
  }

  /** Central event sink: persists transcript, updates meta, forwards to renderer, drives goals. */
  private emit(sessionId: string, event: SessionEvent, runtime?: ActiveSession): void {
    if (runtime) this.controlled.observe(sessionId, runtime, event);
    // Harness-reported catalogs gain only known provider metadata, then pass through user corrections.
    if (event.type === 'models') {
      const live = this.active.get(sessionId);
      if (live) live.models = event.models;
      const settings = this.deps.settings.get();
      const models = enrichModelsFromProviders(event.models, settings.providers);
      event = { ...event, models: applyModelOverrides(models, settings.modelOverrides) };
    }
    const meta = this.get(sessionId);
    const active = this.active.get(sessionId);
    // Harness errors can contain the prompt. Keep normal model/tool output and approval cards,
    // but do not forward arbitrary provider diagnostics into the app's history and logs.
    const shared = (runtime ?? active)?.sharedSkillTurn;
    if (shared) {
      if (event.type === 'error') event = { ...event, message: SHARED_SKILL_RUNTIME_ERROR };
      else if (event.type === 'status' && event.detail && (event.status === 'error' || event.status === 'stopped')) {
        event = { ...event, detail: SHARED_SKILL_RUNTIME_ERROR };
      } else if (event.type === 'item.upsert' && event.item.kind === 'turn' && event.item.error) {
        event = { ...event, item: { ...event.item, error: SHARED_SKILL_RUNTIME_ERROR } };
      } else if (event.type === 'item.upsert' && event.item.kind === 'info' && event.item.level !== 'info') {
        event = { ...event, item: { ...event.item, text: SHARED_SKILL_RUNTIME_ERROR } };
      } else if (event.type === 'meta') {
        const { title: _title, lastError: _lastError, statusDetail: _detail, ...patch } = event.patch;
        event = { ...event, patch };
      }
    }
    // Ownership/configuration are host-owned even if an adapter emits the broad normalized meta shape.
    if (this.controlled.has(sessionId) && event.type === 'meta') {
      const patch = event.patch;
      const { activeModel, activeEffort, title, queued, statusDetail, harnessCommands, harnessCommandList } = patch;
      const allowed = { activeModel, activeEffort, title, queued, statusDetail, harnessCommands, harnessCommandList };
      event = { ...event, patch: Object.fromEntries(Object.entries(allowed).filter(([key]) => key in patch)) };
    }
    switch (event.type) {
      case 'item.upsert': {
        const item = event.item;
        if (active) {
          active.liveItems.set(item.id, item);
          const revisions = (active.itemRevisions ??= new Map());
          revisions.set(item.id, (revisions.get(item.id) ?? 0) + 1);
          active.dirty.add(item.id);
          if (item.kind === 'assistant' && item.text) active.lastAssistantText = item.text;
          if (item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'user') {
            active.mergeHandoffText = item.kind === 'assistant' && !item.streaming && (!item.phase || item.phase === 'final') ? item.text : undefined;
          }
        }
        const streaming = item.kind === 'assistant' && item.streaming;
        if (active && item.kind === 'assistant') {
          if (streaming) this.stream.checkpointStream(sessionId, active, item);
          else active.checkpoints?.delete(item.id);
        }
        if (item.kind === 'turn' && active) {
          active.turnPending = undefined;
          this.compaction.turnEnded(active, item.status);
        }
        if (item.kind === 'turn' && meta) this.onTurnFinished(meta, item);
        if (item.kind === 'user' && meta) this.deps.analytics.recordUserMessage(meta, item);
        if (item.kind === 'tool') {
          // Keep the model from the start of the call: a model switch before its terminal upsert
          // must not move the call to the newly selected model.
          const toolModels = active ? (active.toolModels ??= new Map()) : undefined;
          if (item.status === 'running' && meta?.activeModel && toolModels && !toolModels.has(item.id)) toolModels.set(item.id, meta.activeModel);
          if (item.status !== 'running') {
            const model = toolModels?.get(item.id);
            toolModels?.delete(item.id);
            this.deps.analytics.recordToolCall(sessionId, item, undefined, model);
          }
        }
        break;
      }
      case 'item.delta': {
        const item = active?.liveItems.get(event.id);
        if (item) {
          if (item.kind === 'assistant') {
            if (event.textDelta) item.text += event.textDelta;
            if (event.thinkingDelta) item.thinking = (item.thinking ?? '') + event.thinkingDelta;
            if (item.streaming) this.stream.checkpointStream(sessionId, active!, item);
          } else if (item.kind === 'tool' && event.outputDelta) item.output = (item.output ?? '') + event.outputDelta;
          if (active) {
            const revisions = (active.itemRevisions ??= new Map());
            revisions.set(event.id, (revisions.get(event.id) ?? 0) + 1);
            active.dirty.add(event.id);
          }
        }
        break;
      }
      case 'status': {
        if (meta) {
          if (event.status === 'idle' && active && active.approvals.size) break; // still awaiting
          if (event.status === 'starting' || event.status === 'running' || event.status === 'awaiting' || event.status === 'error') {
            this.gitState.cancel(sessionId);
            this.gitState.invalidate(meta);
          }
          if (event.status === 'running' && active) {
            active.turnBuilderScan?.abort();
            active.turnBuilderScan = undefined;
            if (active.ongoingSettleTimer) {
              clearTimeout(active.ongoingSettleTimer);
              active.ongoingSettleTimer = null;
            }
            active.deferredTurnNotice = null;
            active.deferredGoalContinuation = null;
            // It came while the harness was still starting for the one before it, which it has only been handed by then.
            if (meta.bot) queueMicrotask(() => this.dispatch.cutShort(sessionId));
          }
          if ((event.status === 'stopped' || event.status === 'error') && active) {
            if (active.ongoingSettleTimer) {
              clearTimeout(active.ongoingSettleTimer);
              active.ongoingSettleTimer = null;
            }
            active.deferredTurnNotice = null;
            active.deferredGoalContinuation = null;
            active.ongoingBySource?.clear();
            for (const [childId, child] of active.nativeChildren ?? []) {
              if (child.running) active.nativeChildren.set(childId, { ...child, running: false });
            }
            meta.ongoing = this.builderItems.get(sessionId);
          }
          // The harness process exiting says nothing about the branch's git state: a session
          // parked on pr/merged keeps its git-derived status instead of flipping to stopped.
          const gitParked = event.status === 'stopped' && (meta.status === 'pr' || meta.status === 'merged');
          if (!gitParked) {
            meta.status = event.status;
            meta.statusDetail = event.detail;
          }
          // Only the transitions that end a harness get a line: idle/running flip every turn.
          if (event.status === 'stopped') this.deps.log('info', `[${sessionId}] harness stopped${event.detail ? `: ${event.detail}` : ''}`);
          else if (event.status === 'error') this.deps.log('warn', `[${sessionId}] harness reported an error status${event.detail ? `: ${event.detail}` : ''}`);
          if (event.status === 'idle' || event.status === 'stopped' || event.status === 'error') {
            if (active) {
              if (event.status === 'idle' && !active.turnPending && !active.adapter.busy && !active.uncertain) active.sharedSkillTurn = undefined;
              // A harness that exited will never finish its streaming answer; save what it said.
              const flushed = this.stream.flushLive(sessionId, active, event.status === 'stopped').catch((e) => this.deps.log('warn', `[${sessionId}] live flush failed: ${errorMessage(e)}`));
              if (event.status === 'idle') {
                void flushed.then(() => this.transcripts.scheduleCompaction(sessionId, 'idle'));
              }
              if (event.status === 'stopped') {
                this.dispatch.dropHeld(sessionId);
                // The harness exited on its own: pending approvals would hang forever and the
                // adapter must be disposed, mirroring the fatal-error path.
                void this.disposeRuntime(sessionId, active).catch((e) => this.deps.log('warn', `[${sessionId}] dispose after harness stop failed: ${errorMessage(e)}`));
              }
            } else if (event.status === 'idle') {
              this.transcripts.scheduleCompaction(sessionId, 'idle');
            }
            this.schedulePersist(meta);
          }
          if (event.status === 'stopped' || event.status === 'error') {
            this.dropLease(sessionId, event.status);
          }
          if (event.status === 'stopped' && !gitParked && meta.worktreeBranch) this.gitState.schedule(sessionId);
          // Status events are the live source of truth for the sidebar. Terminal statuses also
          // persist above, but every transition must be published immediately.
          this.pushSessions();
          if (event.status === 'idle') {
            if (this.dispatch.releaseHeld(sessionId)) break;
            this.releaseLeaseIfIdle(sessionId, 'idle', true);
            // Several adapters emit intermediate idle while draining their follow-up queue.
            if (active?.routineQueuedBehindClaudeTurn) active.routineQueuedBehindClaudeTurn = undefined;
            else if (!meta.queued && !active?.adapter.busy && !active?.turnPending && !active?.tearingDown) this.dispatch.reportRoutineIdle(sessionId);
            this.compaction.scheduleAuto(meta.id);
            this.gitState.schedule(meta.id);
            // A goal installed while another turn was in flight belongs to the next turn, not
            // the old reply. Wait for this idle boundary even if that turn was interrupted.
            this.goals.onIdle(sessionId, meta, active);
          }
        }
        break;
      }
      case 'usage':
        if (meta) {
          meta.usage = event.totals;
          this.deps.analytics.recordUsage(meta, event.totals, undefined, event.subagentCostByModel);
          this.schedulePersist(meta);
          this.pushSessionsSoon();
          this.compaction.onUsage(meta, active, event.totals);
        }
        break;
      case 'subagent.run': {
        const children = active ? (active.nativeChildren ??= new Map()) : undefined;
        const previous = children?.get(event.run.runId);
        if (active && children && (!previous || previous.startedAt === event.run.startedAt && previous.running)) {
          children.set(event.run.runId, {
            startedAt: event.run.startedAt,
            running: event.run.status === 'running',
            agent: event.run.agent,
            description: event.run.description,
            mode: event.run.mode,
            turns: event.run.turns,
            toolUses: event.run.toolUses
          });
          this.stream.syncOngoing(sessionId, active);
          if (meta && meta.status === 'idle' && !hasOngoingWork(meta)) this.releaseLeaseIfIdle(sessionId, 'ongoing_settled');
        }
        break;
      }
      case 'ongoing': {
        if (event.source === 'builders') {
          if (runtime || !meta) return;
          if (event.items.length && !meta.archived) this.builderItems.set(sessionId, event.items);
          else this.builderItems.delete(sessionId);
          this.stream.syncOngoing(sessionId, active);
          if (meta.status === 'idle' && !hasOngoingWork(meta)) this.releaseLeaseIfIdle(sessionId, 'ongoing_settled');
        } else if (active) {
          const sources = (active.ongoingBySource ??= new Map());
          if (event.items.length) sources.set(event.source, event.items);
          else sources.delete(event.source);
          this.stream.syncOngoing(sessionId, active);
          if (meta && meta.status === 'idle' && !hasOngoingWork(meta)) this.releaseLeaseIfIdle(sessionId, 'ongoing_settled');
        }
        break;
      }
      case 'subagent':
        if (meta) this.deps.analytics.recordSubagent(meta, event.completion);
        break;
      case 'meta':
        if (meta) {
          Object.assign(meta, event.patch);
          this.schedulePersist(meta);
          if (event.patch.status) this.pushSessions();
          else this.pushSessionsSoon();
        }
        break;
      case 'error':
        // The transcript card is the user's copy; this is the support copy, with the harness named.
        this.deps.log(event.fatal ? 'error' : 'warn', `[${sessionId}] ${meta?.config.harness ?? 'harness'} ${event.fatal ? 'fatal error' : 'error'}: ${event.message}`);
        if (meta) {
          meta.lastError = event.message;
          if (event.fatal) {
            meta.status = 'error';
            meta.statusDetail = event.message;
            meta.queued = 0;
            this.dispatch.dropHeld(sessionId);
            if (active) {
              // Tear the adapter down cleanly so no approval waits forever and streamed items are saved.
              void this.disposeRuntime(sessionId, active, 'error').catch((e) => this.deps.log('warn', `[${sessionId}] dispose after fatal error failed: ${errorMessage(e)}`));
            }
          }
          this.schedulePersist(meta);
          this.pushSessions();
        }
        // Use the same ordered upsert as other transcript items, so a snapshot and its event
        // suffix both see this card. Still publish the original error event for the toast.
        this.emit(sessionId, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'error', text: event.message } });
        break;
      default:
        break;
    }
    this.publish(sessionId, event, true);
  }

  /** Stamps a monotonic sequence onto every event this manager pushes and hands the same
   *  timestamped envelope to observers. `transcriptSnapshot` reports the counter these events
   *  count against, which is what makes a snapshot plus a live stream reconcilable for a remote
   *  client. */
  private publish(sessionId: string, event: SessionEvent, persistUpsert = false): void {
    const control = this.controlled.envelopeControl(sessionId);
    const env: SessionEventEnvelope = { sessionId, event, ts: Date.now(), seq: ++this.seq, ...(control ? { control } : {}) };
    if (event.type === 'item.upsert') {
      const { item } = event;
      const active = this.active.get(sessionId);
      let first = false;
      if (active?.liveItems.has(item.id)) {
        const firstUpserts = (active.firstUpsertSeq ??= new Map());
        first = !firstUpserts.has(item.id);
        if (first) firstUpserts.set(item.id, env.seq);
      }
      // Read before this upsert is written down. A card from an earlier run is only known to the store.
      if ((active?.liveItems.has(item.id) && !first) || this.deps.store.knowsTranscriptItem?.(sessionId, item.id)) env.update = true;
      // Register before delivery can reenter emit, but after Goal/turn handling can publish
      // its own rows. The stream settlement path has already written and only publishes.
      if (persistUpsert) {
        if (active && item.kind === 'assistant' && item.streaming) {
          if (first) void this.deps.store.reserveTranscriptPosition(sessionId, item).catch((e) => this.deps.log('warn', `[${sessionId}] transcript reservation failed (${item.id}): ${errorMessage(e)}`));
        } else {
          const rev = active?.itemRevisions?.get(item.id);
          this.appendTranscript(sessionId, item, active, rev);
        }
      }
    }
    this.deps.pushEvent(env);
    for (const listener of [...this.listeners]) {
      try { listener(env); }
      catch (e) { this.deps.log('warn', `session event observer failed: ${errorMessage(e)}`); }
    }
  }

  /** Transcript appends must never reject into the void; log a warning instead. */
  private appendTranscript(sessionId: string, item: TranscriptItem, active?: ActiveSession, rev?: number): void {
    const raw = this.controlled.trackWrite(sessionId, this.deps.store.appendTranscript(sessionId, item));
    let flightEntry: { rev: number; promise: Promise<void> } | undefined;
    if (active && rev !== undefined) {
      const inFlight = (active.inFlightWrites ??= new Map());
      flightEntry = { rev, promise: raw };
      inFlight.set(item.id, flightEntry);
    }
    raw.then(
      () => {
        if (active && rev !== undefined) {
          if (flightEntry && active.inFlightWrites?.get(item.id) === flightEntry) active.inFlightWrites.delete(item.id);
          const persisted = (active.persistedRevisions ??= new Map());
          if ((persisted.get(item.id) ?? 0) < rev) persisted.set(item.id, rev);
          if (active.itemRevisions?.get(item.id) === rev) active.dirty.delete(item.id);
        }
      },
      (e) => {
        if (active && flightEntry && active.inFlightWrites?.get(item.id) === flightEntry) active.inFlightWrites.delete(item.id);
        this.deps.log('warn', `[${sessionId}] transcript append failed (${item.kind} ${item.id}): ${errorMessage(e)}`);
      }
    );
  }

  private onTurnFinished(meta: SessionMeta, turn: Extract<TranscriptItem, { kind: 'turn' }>): void {
    this.deps.analytics.recordTurn(meta, turn);
    // One line per turn is the timeline a slow or expensive session is diagnosed from.
    this.deps.log(
      turn.status === 'failed' ? 'warn' : 'info',
      `[${meta.id}] turn ${turn.status}${turn.durationMs !== undefined ? ` in ${(turn.durationMs / 1000).toFixed(1)}s` : ''}${turn.usage ? ` (${turn.usage.inputTokens} in / ${turn.usage.outputTokens} out)` : ''}${turn.costUsd ? ` $${turn.costUsd.toFixed(4)}` : ''}${turn.error ? `: ${turn.error}` : ''}`
    );
    const active = this.active.get(meta.id);
    // Capture the answer and turn ownership synchronously, before another turn can change either.
    const text = active?.lastAssistantText ?? '';
    if (active) active.lastAssistantText = '';
    const skipFollowup = this.controlled.has(meta.id) || !!active?.sharedSkillTurn;
    const handoff = active?.mergeHandoffText;
    if (active) active.mergeHandoffText = undefined;
    if (handoff && !skipFollowup && turn.status === 'completed' && HARNESS_BY_ID[meta.config.harness].capabilities.mergeByReply) {
      const request = handoffSuggestion(handoff);
      if (request) {
        const posted = this.postMergeRequest(meta.id, request, 'handoff');
        if (posted instanceof Promise) void posted.then(accepted => {
          if (!accepted) this.deps.log('warn', `[${meta.id}] merge handoff reply did not produce a card`);
        });
      }
    }
    const scan = this.deps.scanTurnBuilders;
    if (!scan || !active || meta.archived || this.controlled.has(meta.id) || turn.status === 'interrupted') {
      this.finishTurnNotice(meta, turn, active, text, skipFollowup);
      return;
    }

    const cwd = meta.cwd;
    active.turnBuilderScan?.abort();
    const scanController = active.turnBuilderScan = new AbortController();
    const { signal } = scanController;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { scanController.abort(); resolve(undefined); }, 1_000);
      timer.unref?.();
    });
    // Scan only the Lead's checkout; never hold completion past the deadline or apply a late scan.
    void Promise.race([deadline, Promise.resolve().then(() => scan({ id: meta.id, cwd }, signal))])
      .catch((error) => {
        this.deps.log('debug', `[${meta.id}] turn-end Builder scan failed: ${errorMessage(error)}`);
        return undefined;
      }).then((items) => {
        clearTimeout(timer);
        if (active.turnBuilderScan !== scanController) return;
        active.turnBuilderScan = undefined;
        const current = this.get(meta.id);
        if (!current || current.archived || current.cwd !== cwd || this.active.get(meta.id) !== active || active.tearingDown || active.turnPending) return;
        if (!signal.aborted && items) this.replaceBuilderItems(meta.id, items);
        this.finishTurnNotice(current, turn, active, text, skipFollowup);
      });
  }

  private isQuiet(meta: SessionMeta, turn: LimitedTurn): boolean {
    return !!meta.bot && this.deps.bots?.quietTurn(meta, turn) === true;
  }

  private finishTurnNotice(meta: SessionMeta, turn: Extract<TranscriptItem, { kind: 'turn' }>, active: ActiveSession | undefined,
    text: string, skipFollowup: boolean): void {
    const ongoingActive = !!active && hasOngoingWork(meta);
    // If autonomous background work (subagents, background tasks, hooks) is still running when this
    // parent turn finishes, defer the "done · not viewed" badge and desktop notification until that
    // background work settles (or is superseded by its follow-up parent turn).
    if (turn.status !== 'interrupted' && ongoingActive) {
      active.deferredTurnNotice = { ts: turn.ts, status: turn.status, ...(turn.error ? { error: turn.error } : {}) };
    } else {
      // A turn that ends with nobody looking stays "done · not viewed" until the session is viewed.
      // An interrupt is the user's own doing, and a bot speaks for its jobs itself.
      const quiet = this.isQuiet(meta, turn);
      if (turn.status !== 'interrupted' && !quiet && !meta.archived && !this.deps.isViewing?.(meta.id)) {
        meta.unseenAt = turn.ts;
        if (turn.status === 'failed') meta.unseenFailed = true;
        else delete meta.unseenFailed;
        this.schedulePersist(meta);
        this.pushSessions();
      }
      if (turn.status !== 'interrupted' && !quiet) {
        this.deps.notify(
          meta.id,
          meta.title,
          turn.status === 'completed' ? 'Turn finished' : `Turn ${turn.status}${turn.error ? `: ${turn.error}` : ''}`,
          turn.status === 'completed' ? 'turnCompleted' : 'turnFailed'
        );
      }
    }
    // The selected model may echo skill text. Do not forward its reply to a titling model.
    if (skipFollowup) return;
    if (active && turn.status === 'completed') {
      this.scheduleLlmTitle(meta.id, { turnReply: text });
      this.goals.onTurnCompleted(meta, active, text, ongoingActive);
    }
  }

  async goal(id: string, action: GoalAction, opts: GoalActionOpts): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.withoutControlled(id, () => this.goals.applyAction(id, action, opts));
  }

  /** Recomputes `/goal` ownership everywhere: the preference is app-wide and the advertised lists are per harness. */
  refreshGoalDrivers(): Promise<void> {
    return this.goals.refreshDrivers();
  }

  private applyGoalDriver(meta: SessionMeta, current = () => true): Promise<boolean> {
    return this.goals.applyDriver(meta, current);
  }

  /**
   * Switches a session to another harness in place, keeping its workspace, worktree, and transcript.
   * Any running harness is stopped first and prior conversation is handed over on the next message.
   */
  async switchHarness(id: string, harness: HarnessId, opts: { model?: ModelRef; acpAgent?: string } = {}): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.harnessSwitch.switchOwned(id, harness, opts);
  }

  /** Clears a pending cross-harness/fork conversation handoff while keeping the workspace and local transcript. */
  async discardPendingHandoff(id: string): Promise<SessionMeta> {
    return this.harnessSwitch.discardPendingHandoff(id);
  }

  /**
   * A worktree branch name for what the first prompt asks for. The background model that titles
   * sessions names it when one is usable (the utility model, else the model chosen for the
   * session); otherwise, or when it fails, the prompt's own words with the filler dropped.
   */
  suggestBranchName(prompt: string, model?: ModelRef): Promise<{ name: string; source: 'model' | 'prompt' }> {
    return this.lifecycle.suggestBranchName(prompt, model);
  }

  async fork(id: string, harness?: HarnessId): Promise<SessionMeta | null> {
    // A job can be forked into a session of the user's own; a conversation and a review have no workspace to fork.
    if (this.get(id)?.bot?.role !== 'job') this.assertNotBotOwned(id);
    this.assertNotSwitchingHarness(id);
    return this.withConfigDispatch(id, () =>
      forkSession(
        {
          store: this.deps.store,
          getSession: (sessionId) => this.get(sessionId),
          transcript: (sessionId) => this.transcript(sessionId),
          settings: () => this.settings(),
          pushSessions: () => this.pushSessions(),
          log: (level, message) => this.deps.log(level, message)
        },
        id,
        harness
      )
    );
  }

  readToolOutputBlob(id: string, hash: string): Promise<{ content: string | null; bytes?: number }> {
    return this.transcripts.readToolOutputBlob(id, hash);
  }

  exportMarkdown(id: string): Promise<string> {
    return this.transcripts.exportMarkdown(id);
  }

  async projectRootFor(cwd: string): Promise<string | null> {
    return gitRoot(cwd);
  }
}
