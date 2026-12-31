/** Owns sessions: transcripts, approvals, goals, worktrees, and resuming a session after a restart. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
  MergeCard,
  ModelRef,
  PermissionMode,
  SessionConfig,
  SessionEvent,
  SessionEventEnvelope,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../shared/types';
import { handoffSuggestion, mergeSuggestion } from './merge-suggestion';
import { SessionEndpoints } from './mcp/session-endpoints';
import { branchNameFromText, branchSlug, normalizeBranchPrefix } from '../shared/branch-prefix';
import { fastModeSupport } from '../shared/fast-mode';
import { HARNESS_BY_ID, assertPermissionModeOffered, assertRunnableHarness, closestPermissionMode } from '../shared/harness-meta';
import { hasOngoingWork, sameOngoingItems, type OngoingItem } from '../shared/ongoing';
import { isAccepted, validateQuestionResponse } from '../shared/question-response';
import { isSharedSkillCommand, parseSharedSkillCommand, sharedSkillSupported, type SharedSkillReceipt } from '../shared/shared-skills';
import { createAdapter } from './harness/registry';
import { ownedAdapter } from './process-context';
import { renderForkContext } from './fork-context';
import { promptWithFiles, removeFiles, retainAnswerImages, retainMessageFiles } from './message-files';
import { builtinServerIds, resolveForSession } from './mcp';
import type { ApprovalDraft, HarnessContext } from './harness/types';
import { createWorktree, gitDeleteBranch, gitRoot, gitWorktrees, removeWorktree, restoreWorktree, slugify, worktreeAddForBranch, worktreeInfo, type PrRef } from './git';
import { cleanSessionTempDir, ensureSessionTempDir, sessionTempDir } from './session-env';
import { WorktreeLeaseConflictError, type WorktreeLeaseInfo, type WorktreeLeaseMode } from '../shared/worktree-leases';
import { canonicalCwdKey, WorktreeLeaseManager } from './worktree-leases';
import { forceDropWorktree } from './worktree-lifecycle';
import { isValidRunId, listSubagentRuns, readSubagentRun } from './subagents';
import { subagentSupport, type AgentTypeInfo, type SubagentRun, type SubagentRunSummary } from '../shared/subagents';
import { emptyUsage, enrichModelsFromProviders } from './models/static-models';
import { applyModelOverrides } from '../shared/model-overrides';
import { deferred, errorMessage, shortId } from './util/async';
import { readJson, writeJson } from './util/fs';
import { finalizeTranscriptPage, resolvePageBounds, type ByteSpan } from './transcript-index';
import type { TranscriptPage } from '../shared/transcript-page';
import type { LimitedTurn } from '../shared/usage-limit';
import { generateBranchName, generateSessionTitle, titleFromPrompt } from './session-title';
import type { ParsedChatImport } from './chat-import';
import { representsChatImport } from './chat-import-identity';
import { SessionCompactionController } from './session-compaction';
import { exportSessionMarkdown, forkSession } from './session-fork';
import { SessionGitStateController } from './session-git-state';
import { SessionGoalController, type GoalAction, type GoalActionOpts } from './session-goal';
import { seedSessionPreamble, SessionPreamble } from './session-preamble';
import { SessionStreamController } from './session-stream';
import {
  ALTERNATE_FORK_CONTEXT_FILE,
  describeModel,
  describeResume,
  FORK_CONTEXT_FILE,
  isPlaceholderTitle,
  measureUserInput,
  type ActiveSession,
  type ControlledTurn,
  type ControlledTurnResult,
  type SessionActivity,
  type SessionManagerDeps,
  type SessionSendSource
} from './session-types';
import type { Routine } from '../shared/routines';
import type { RoutineDelivery, RoutineSessionState } from './routines/scheduler';

export { titleFromPrompt };
export type { ControlledTurnResult, SessionActivity, SessionManagerDeps };

/** How stale a session's `lastViewedAt` may get before viewing it again rewrites the stamp. */
const VIEW_STAMP_REFRESH_MS = 5 * 60_000;

/** An ordinary Stop gives a disposing adapter this long (above every adapter's own shutdown
 * deadline) before the session is released anyway; the disposal itself carries on regardless. */
const ORDINARY_DISPOSE_WAIT_MS = 20_000;

/** A controlled turn's authorization was withdrawn before its runtime started: not a harness fault. */
class ControlledStartRefused extends Error {}

const SHARED_SKILL_RUNTIME_ERROR = 'The harness reported an error during the Shared skill turn.';

/** A message for a bot's session that waits for a turn of its own. */
interface HeldMessage {
  item: string;
  send: () => Promise<void>;
  /** The turn under way ends for it. */
  urgent: boolean;
}

/** Internal only: never read the payload or authority for a Shared turn from a generic UserInput. */
/** A host-authored turn on its way. `handOff` names the transcript item it went out as. */
type HostDelivery = { signal: AbortSignal; handOff(item: string): void };
type HostReceipt = { item: Pick<Extract<TranscriptItem, { kind: 'user' }>, 'routine' | 'bot'>; label: string; delivery?: HostDelivery };
interface RoutineAdmission {
  handOff?: () => void;
  check(): void;
  record(): void;
  reportFailure(error: unknown): void;
}

interface SharedSkillAdmission {
  assertCurrent(): void;
  beforeSend(): Promise<void>;
  record(active: ActiveSession): void;
}

/** Title calls per session per run: one on the first message, one more if that one came back empty. */
const MAX_TITLE_ATTEMPTS = 2;

type SharedSkillResolver = (name: string) => Promise<{ receipt: SharedSkillReceipt; content: string }>;

export class SessionManager {
  private active = new Map<string, ActiveSession>();
  /** Reserved synchronously, including preparation and the terminal persistence barrier. */
  private controlled = new Map<string, ControlledTurn>();
  private controlledCreations = new Map<string, { hash: string; promise: Promise<SessionMeta> }>();
  /** A controlled runtime is never reused: late events cannot become another operation's reply. */
  private fencedRuntimes = new WeakSet<ActiveSession>();
  /** Serialize imports so concurrent requests cannot publish the same source conversation twice. */
  private importQueue: Promise<void> = Promise.resolve();
  /** No turn or second settings change may race a premium-speed transition. */
  private fastModeUpdates = new Set<string>();
  /** Hold turn admission while Antigravity acknowledges and persists a permission change. */
  private antigravityModeUpdates = new Set<string>();
  /** Count ordinary operations across awaits; callers do not exclude one another. */
  private configDispatches = new Map<string, number>();
  /** Messages for a bot's session that came during a turn. Each starts a turn of its own once that one is over. */
  private held = new Map<string, HeldMessage[]>();
  /** Exclusive admission across in-place harness switch and handoff discard persistence. */
  private harnessSwitches = new Map<string, symbol>();
  /** Sessions whose previous runtime disposal failed or left writers unproven; cleared on explicit Stop or deletion. */
  private unprovenDisposals = new Set<string>();
  /** Occupies ordinary admission even before an idle runtime has been started. */
  private sharedSkillAdmissions = new Map<string, { canceled: boolean }>();
  /** Blocks turn admission and ordinary edits during the checked housekeeping commit. */
  private housekeepArchives = new Set<string>();
  /** Last runtime created per session. An ordinary runtime is fenced only once a newer one exists. */
  private runtimeSeq = new Map<string, number>();
  /** Ordinary runtimes still disposing after Stop released their session. Controlled turns only:
   * they never block the session itself. */
  private retiring = new Map<string, Set<ActiveSession>>();
  /** How many callers keep each session's lease. See `keepLease`. */
  private readonly keptLeases = new Map<string, number>();
  private listeners = new Set<(env: SessionEventEnvelope) => void>();
  /** Prevents overlapping background transcript compaction for the same session. */
  private compactingTranscripts = new Set<string>();
  // Builders are app-owned, so they can outlive a harness runtime or precede its startup.
  private builderItems = new Map<string, OngoingItem[]>();
  private persistTimers = new Map<string, NodeJS.Timeout>();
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
      sendGoalPrompt: (sessionId, input) => this.sendAs(sessionId, input, 'goal'),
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
      writeTranscriptItem: (sessionId, item) => this.trackControlledWrite(sessionId, this.deps.store.appendTranscript(sessionId, item)),
      publish: (sessionId, event) => this.publish(sessionId, event),
      schedulePersist: (meta) => this.schedulePersist(meta),
      pushSessions: () => this.pushSessions(),
      notify: (sessionId, title, body, soundEvent) => this.deps.notify(sessionId, title, body, soundEvent),
      advanceGoalContinuation: (meta, active) => this.goals.advanceContinuation(meta, active)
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
      if (!this.active.has(id) && !this.retiring.get(id)?.size) void this.cleanSessionTemp(id, true);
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
    if ((this.held.get(id)?.length ?? 0) > 0) return;
    this.dropLease(id, reason);
  }

  private async cleanSessionTemp(id: string, onlyIfInactive = false): Promise<void> {
    try {
      const removed = await cleanSessionTempDir(
        this.deps.store.sessionDir(id),
        onlyIfInactive ? () => !this.active.has(id) && !this.retiring.get(id)?.size : undefined
      );
      if (removed) {
        this.deps.diagnostics?.emit({
          level: 'info',
          subsystem: 'worktree',
          event: 'worktree.temp_cleaned',
          sessionId: id,
          ok: true
        });
      }
    } catch (error) {
      this.deps.log('warn', `[${id}] could not clean session temp dir: ${errorMessage(error)}`);
      this.deps.diagnostics?.emit({
        level: 'warn',
        subsystem: 'worktree',
        event: 'worktree.temp_clean_failed',
        sessionId: id,
        ok: false,
        meta: { error: errorMessage(error) }
      });
    }
  }

  private async rollbackCreatedWorktree(
    sessionId: string,
    created: { projectRoot: string; path: string; branch: string; createdBranch: boolean }
  ): Promise<void> {
    const failures: string[] = [];
    try {
      await removeWorktree(created.projectRoot, created.path, { force: true });
    } catch (error) {
      failures.push(`removeWorktree: ${errorMessage(error)}`);
    }
    if (created.createdBranch) {
      try {
        const deleted = await gitDeleteBranch(created.projectRoot, created.branch, true);
        if (!deleted.ok && deleted.error && !/not found/i.test(deleted.error)) {
          failures.push(`deleteBranch: ${deleted.error}`);
        }
      } catch (error) {
        failures.push(`deleteBranch: ${errorMessage(error)}`);
      }
    }
    const ok = failures.length === 0;
    if (!ok) {
      this.deps.log('warn', `[${sessionId}] failed-create worktree rollback incomplete (${created.path}, ${created.branch}): ${failures.join('; ')}`);
    } else {
      this.deps.log('info', `[${sessionId}] rolled back newly created worktree ${created.path}${created.createdBranch ? ` and branch ${created.branch}` : ''}`);
    }
    this.deps.diagnostics?.emit({
      level: ok ? 'info' : 'warn',
      subsystem: 'worktree',
      event: 'worktree.rollback',
      sessionId,
      ok,
      meta: {
        path: created.path,
        branch: created.branch,
        removedBranch: created.createdBranch,
        ...(failures.length ? { error: failures.join('; ') } : {})
      }
    });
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
    this.deps.pushSessions(this.list());
  }

  /** Debounced per session; a persist never resurrects a session deleted in the meantime. */
  private schedulePersist(meta: SessionMeta): void {
    meta.updatedAt = Date.now();
    this.deps.store.markDirty?.(meta.id);
    const prev = this.persistTimers.get(meta.id);
    if (prev) clearTimeout(prev);
    this.persistTimers.set(
      meta.id,
      setTimeout(() => {
        this.persistTimers.delete(meta.id);
        // Fire-and-forget: a failed index write must not become an unhandled rejection.
        if (this.deps.store.get(meta.id)) this.trackControlledWrite(meta.id, Promise.resolve(this.deps.store.upsert(meta))).catch((e) => this.deps.log('warn', `meta persist failed: ${errorMessage(e)}`));
      }, 300)
    );
  }

  private cancelPersist(id: string): void {
    const t = this.persistTimers.get(id);
    if (t) clearTimeout(t);
    this.persistTimers.delete(id);
  }

  /** Re-runs the PR/merge state check after a local /pr or /merge completes outside a turn. */
  refreshGitState(id: string): void {
    this.gitState.refresh(id);
  }

  /** Appends a persistent info line to a session's transcript (renderer-visible, survives restart). */
  note(id: string, text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level, text } });
  }

  /** The only operation a runtime can request here is posting a suggestion in its own transcript. No
   * GitHub credentials, GitHub reads or writes, or approval resolvers live on this transport. */
  private readonly mergeGateway = new SessionEndpoints();

  // A pending suggestion belongs to the session, not the adapter that posted it. Restore only
  // on demand; ordinary turns and runtime starts never need to load the transcript for this.
  private readonly pendingMerges = new WeakMap<SessionMeta, Map<string, MergeCard>>();
  private readonly mergeReads = new WeakMap<ActiveSession, Promise<TranscriptItem[]>>();

  private postMergeRequest(id: string, input: unknown, source: 'tool' | 'handoff', connected = () => true): boolean | Promise<boolean> {
    const meta = this.get(id);
    const active = this.active.get(id);
    // A bot asks for its jobs' merges itself, in its own conversation.
    if (!meta || meta.bot || !active || active.tearingDown || active.sharedSkillTurn || this.controlled.has(id) ||
        meta.archived || meta.config.permissionMode === 'plan') return false;
    const settings = this.settings();
    if (settings.mcpDisabledBuiltins?.includes('vocs-merge') || settings.mcpProjectState?.[meta.config.projectRoot]?.disabledBuiltin?.includes('vocs-merge')) return false;
    const parsed = mergeSuggestion.safeParse(input);
    if (!parsed.success) return false;
    const request = parsed.data;
    const pending = this.pendingMerges.get(meta);
    if (!pending) {
      const prefix = active.transcriptPrefixBytes;
      const read = this.mergeReads.get(active) ?? this.deps.store.readTranscript(id);
      this.mergeReads.set(active, read);
      return read.then(items => {
        if (this.active.get(id) !== active || this.get(id) !== meta || active.transcriptPrefixBytes !== prefix) return false;
        if (!this.pendingMerges.has(meta)) {
          const restored = new Map<string, MergeCard>();
          for (const stored of items) {
            // A dismissal or merge may have overtaken the read.
            const item = active.liveItems.get(stored.id) ?? stored;
            if (item.kind === 'info' && item.mergeRequest?.sessionId === id && !item.mergeRequest.outcome) restored.set(item.id, item.mergeRequest);
          }
          this.pendingMerges.set(meta, restored);
        }
        // Recheck ownership and switches, then check and insert without another await.
        return connected() && this.postMergeRequest(id, request, source, connected);
      }).catch(() => {
        this.deps.log('warn', `[${id}] could not restore pending merge requests`);
        return false;
      }).finally(() => {
        if (this.mergeReads.get(active) === read) this.mergeReads.delete(active);
      });
    }
    for (const previous of pending.values()) {
      if (previous.url === request.url && previous.head === request.head && previous.base === request.base) return true;
    }
    const cardId = shortId('merge_');
    const mergeRequest = { ...request, sessionId: id, source };
    pending.set(cardId, mergeRequest);
    this.emit(id, { type: 'item.upsert', item: {
      kind: 'info', level: 'info', id: cardId, ts: Date.now(), text: `Merge requested: ${request.url} — ${request.summary}`,
      mergeRequest
    } });
    return true;
  }

  resolveMergeCard(id: string, item: Extract<TranscriptItem, { kind: 'info' }>, outcome: 'merged' | 'dismissed', method?: GitMergeMethod): void {
    if (!item.mergeRequest || item.mergeRequest.sessionId !== id || item.mergeRequest.outcome) throw new Error('This merge request is no longer pending.');
    const meta = this.get(id);
    if (meta) this.pendingMerges.get(meta)?.delete(item.id);
    const resolved = outcome === 'merged' && method ? { ...item.mergeRequest, outcome, method } : { ...item.mergeRequest, outcome };
    this.emit(id, { type: 'item.upsert', item: { ...item, text: `Merge request ${outcome}: ${item.mergeRequest.url}`, mergeRequest: resolved } });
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
    const entries = [...this.persistTimers];
    this.persistTimers.clear();
    await Promise.all(
      entries.map(([id, t]) => {
        clearTimeout(t);
        const meta = this.deps.store.get(id);
        return meta ? this.deps.store.upsert(meta).catch((e) => this.deps.log('warn', `[${id}] meta persist during shutdown failed: ${errorMessage(e)}`)) : Promise.resolve();
      })
    );
    await this.deps.store.flushTranscriptIndices?.();
  }

  async importChats(chats: ParsedChatImport[], options: { repairOnly?: boolean } = {}): Promise<{ imported: SessionMeta[]; skipped: number }> {
    const run = this.importQueue.then(async () => {
      const imported: SessionMeta[] = [];
      const roots = new Set<string>();
      let skipped = 0;
      const registerRoots = async (): Promise<void> => {
        if (!roots.size) return;
        const settings = this.settings();
        const folders = [...new Set([...settings.folders, ...roots])];
        const recentProjects = [...new Set([...roots, ...settings.recentProjects])].slice(0, 12);
        if (!isDeepStrictEqual(folders, settings.folders) || !isDeepStrictEqual(recentProjects, settings.recentProjects)) {
          await this.deps.settings.update({ folders, recentProjects });
        }
      };
      try {
        try {
          for (const { candidate, items } of chats) {
            const existing = this.deps.store.list().find((session) => representsChatImport(session, candidate));
            if (existing) {
              // A previous batch may have saved the session but failed to register its project.
              if (existing.config?.projectRoot) roots.add(existing.config.projectRoot);
              skipped++;
              continue;
            }
            // Repair must never recreate a chat deleted since its preview was shown.
            if (options.repairOnly) throw new Error('This conversation is no longer in Vocs Code. Scan again before repairing registration.');
            const id = `import_${createHash('sha256').update(`${candidate.source}\0${candidate.sourceSessionId}`).digest('hex').slice(0, 32)}`;
            const collision = this.deps.store.get(id);
            if (collision) throw new Error('Imported session identifier is already in use');
            const harness = candidate.source;
            const model = this.settings().defaultModelByHarness[harness];
            const meta: SessionMeta = {
              id,
              importedFrom: { source: candidate.source, sessionId: candidate.sourceSessionId },
              title: candidate.title,
              createdAt: candidate.createdAt,
              updatedAt: candidate.updatedAt,
              lastUserMessageAt: items.filter((item) => item.kind === 'user').at(-1)?.ts,
              config: { harness, projectRoot: candidate.projectRoot, permissionMode: 'ask', useWorktree: false, model },
              cwd: candidate.projectRoot,
              status: 'idle',
              queued: 0,
              harnessRef: {},
              usage: emptyUsage(),
              activeModel: model
            };
            seedSessionPreamble(meta, 'import');
            await this.deps.store.importSession(meta, items, renderForkContext(items, harness, harness));
            imported.push(meta);
            roots.add(meta.config.projectRoot);
          }
        } catch (error) {
          try {
            await registerRoots();
          } catch (registrationError) {
            // Preserve the original import error; a retry still repairs registration for committed rows.
            this.deps.log('warn', `Imported project registration failed: ${errorMessage(registrationError)}`);
          }
          throw error;
        }
        await registerRoots();
        return { imported, skipped };
      } finally {
        if (imported.length) this.pushSessions();
      }
    });
    this.importQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async create(req: CreateSessionRequest): Promise<SessionMeta> {
    return this.createWithId(req, shortId('s_'));
  }

  /** A bot's conversation, job session or review, which works in `reviewCopy`. It adds no folder to the sidebar and sends nothing yet. */
  async createForBot(req: CreateSessionRequest, bot: BotSessionTag, reviewCopy?: string): Promise<SessionMeta> {
    if (req.initialPrompt !== undefined || req.goal !== undefined) throw new Error('A bot session starts with a bot turn');
    if ((bot.role === 'review') !== !!reviewCopy) throw new Error('A review needs its own copy');
    return this.createWithId(req, shortId('s_'), undefined, undefined, undefined, bot, reviewCopy);
  }

  /** The bot decides when its sessions end; the generic session actions must not do it underneath. */
  private assertNotBotOwned(id: string): void {
    this.assertNoReview(id);
    const bot = this.get(id)?.bot;
    if (bot) throw new Error(bot.role === 'chat' ? 'Change this in the bot’s settings.' : 'A bot manages this session. Stop or drop its job instead.');
  }

  /** Nobody writes to a reviewer or changes it: it would no longer be the review that was started. */
  private assertNoReview(id: string): void {
    if (this.get(id)?.bot?.role === 'review') throw new Error('This is a review. It can be read here, and stopped on its job’s card.');
  }

  /** Stops a bot's session and files it away, or brings a conversation back. Its folder is the bot's to clean up. */
  async archiveForBot(id: string, archived = true): Promise<void> {
    if (!this.get(id)?.bot) throw new Error('Not a bot session');
    await this.withoutControlled(id, () => this.archiveUncontrolled(id, archived, false, false));
  }

  /** Follows a bot's new name and, when `runsOn` is given, its new harness or model, which only an idle conversation can change. */
  async reconfigureForBot(id: string, next: { name: string; runsOn?: { harness: HarnessId; model?: ModelRef } }): Promise<void> {
    const meta = this.get(id);
    if (meta?.bot?.role !== 'chat') throw new Error('Not a bot conversation');
    const { runsOn } = next;
    if (runsOn && meta.config.harness !== runsOn.harness) await this.switchOwned(id, runsOn.harness, runsOn.model ? { model: runsOn.model } : {});
    else if (runsOn) {
      await this.stop(id);
      const model = runsOn.model ?? this.settings().defaultModelByHarness[runsOn.harness];
      await this.patchUncontrolled(id, { config: { ...meta.config, model }, activeModel: model });
    }
    await this.patchUncontrolled(id, { title: next.name });
  }

  /** Removes a bot's conversation with its transcript. */
  async deleteForBot(id: string): Promise<void> {
    if (!this.get(id)?.bot) throw new Error('Not a bot session');
    await this.deleteUncontrolled(id, false);
  }

  /** Posts a card the host authored, whether or not a runtime is up. */
  postCard(id: string, card: Pick<Extract<TranscriptItem, { kind: 'info' }>, 'text' | 'mergeRequest' | 'botJob' | 'botSuggestion'>): string {
    const item: TranscriptItem = { id: shortId(card.mergeRequest ? 'merge_' : 'i_'), kind: 'info', ts: Date.now(), level: 'info', ...card };
    this.emit(id, { type: 'item.upsert', item });
    return item.id;
  }

  /** Desktop-owner entry point; reject invalid or stale selections before worktree/session effects. */
  async createWithSharedSkill(req: CreateSessionRequest, resolve: SharedSkillResolver, expected?: string): Promise<SessionMeta> {
    const text = req.initialPrompt ?? '';
    const command = parseSharedSkillCommand(text);
    if (!command) throw new Error('Use /skill <name> [task].');
    if (!sharedSkillSupported(req.config.harness)) throw new Error('This harness does not support Shared skills.');
    if (req.goal?.trim() || req.initialImages?.length || req.initialFiles?.length) {
      throw new Error('A Shared skill first prompt cannot include attachments or a Goal.');
    }
    const { receipt } = await resolve(command.name);
    if (expected && expected !== receipt.revision) throw new Error('The selected Shared skill revision changed. Select it again before sending.');
    return this.createWithId(req, shortId('s_'), undefined, undefined, { text, resolve, revision: receipt.revision });
  }

  /** Host-only identity, allocated before worktree effects. The journal owns crash reconciliation;
   * an absent session after a crash is not permission to replay an uncertain creation. A worktree is
   * created only with every write confined to `confineTo`, the enrolled project. */
  async createControlled(req: CreateSessionRequest, operationId: string, confineTo: string): Promise<SessionMeta> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)) throw new Error('Invalid control operation ID');
    if (req.initialPrompt !== undefined || req.initialImages !== undefined || req.initialFiles !== undefined || req.goal !== undefined) throw new Error('Controlled creation cannot dispatch initial input or goals');
    operationId = operationId.toLowerCase();
    const id = `s_control_${operationId.replaceAll('-', '')}`;
    const request = structuredClone(req);
    const canonical = JSON.stringify(request, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
    const requestHash = createHash('sha256').update(canonical).digest('hex');
    const pending = this.controlledCreations.get(id);
    if (pending && pending.hash !== requestHash) throw new Error('Control creation payload conflicts with this operation');
    const existing = this.get(id);
    if (existing) {
      if (existing.controlCreation?.operationId !== operationId || existing.controlCreation.requestHash !== requestHash) throw new Error('Control creation identity conflicts with an existing session');
      await this.deps.store.upsert(existing);
      return existing;
    }
    if (pending) return pending.promise;
    const promise = Promise.resolve().then(() => this.createWithId(request, id, { operationId, requestHash }, confineTo));
    // Keep a failed attempt too: it may have created a worktree before the session write failed.
    this.controlledCreations.set(id, { hash: requestHash, promise });
    return promise;
  }

  private async createWithId(
    req: CreateSessionRequest, id: string, controlCreation?: SessionMeta['controlCreation'], confineTo?: string,
    shared?: { text: string; resolve: SharedSkillResolver; revision: string }, bot?: BotSessionTag, reviewCopy?: string
  ): Promise<SessionMeta> {
    if (req.config.fastMode !== undefined && typeof req.config.fastMode !== 'boolean') throw new Error('Fast mode must be a boolean');
    const settings = this.settings();
    const { piRuntime, ...requestedConfig } = req.config;
    const runtime = requestedConfig.harness === 'pi' && (piRuntime === 'sdk' || piRuntime === 'cli') ? piRuntime : undefined;
    const sdk = runtime === 'sdk';
    let cfg: SessionConfig = { ...requestedConfig, ...(runtime ? { piRuntime: runtime } : {}), fastMode: req.config.fastMode === true };
    assertRunnableHarness(cfg.harness);
    assertPermissionModeOffered(cfg.harness, cfg.permissionMode);
    if (cfg.harness === 'antigravity') {
      if (controlCreation || req.goal?.trim()) throw new Error('Antigravity sessions are driven by direct user prompts.');
    }
    if (cfg.fastMode) {
      const support = fastModeSupport(cfg.harness, cfg.model ?? (sdk ? undefined : settings.defaultModelByHarness[cfg.harness]), settings.providers);
      if (!support.supported || cfg.codexModelProvider) throw new Error(support.reason ?? 'Fast mode is not supported by this custom Codex provider.');
    }
    let cwd = reviewCopy ?? cfg.projectRoot;
    let worktreeBranch: string | undefined;
    let createdWorktree: { projectRoot: string; path: string; branch: string; createdBranch: boolean } | undefined;
    let sharedWithSession: SessionMeta | undefined;
    if (req.checkoutBranch) {
      if (confineTo) throw new Error('Controlled creation cannot check out a branch');
      // Reuse an existing worktree on the branch; otherwise create one for it.
      if (!/^[\w][\w./-]*$/.test(req.checkoutBranch)) throw new Error('Invalid branch name');
      const wts = await gitWorktrees(cfg.projectRoot);
      const existing = wts.worktrees.find((w) => w.branch === req.checkoutBranch);
      if (existing) {
        const mode: WorktreeLeaseMode = cfg.permissionMode === 'plan' || bot?.role === 'chat' ? 'read' : 'write';
        const conflict = await this.leases.checkConflict(existing.path, id, mode, this.leaseOwnerGroup(bot));
        if (conflict) {
          const canonical = await canonicalCwdKey(existing.path);
          if (!req.overrideWriterLease) {
            this.leases.recordPreflight('conflict', id, conflict, canonical);
            throw new WorktreeLeaseConflictError(conflict);
          }
          this.leases.recordPreflight('override', id, conflict, canonical);
        }
        const existingKey = await canonicalCwdKey(existing.path);
        for (const other of this.deps.store.list()) {
          if (other.id === id || other.archived) continue;
          if ((await canonicalCwdKey(other.cwd)) === existingKey) {
            sharedWithSession = other;
            break;
          }
        }
        cwd = existing.path;
        worktreeBranch = req.checkoutBranch;
      } else {
        const wt = await worktreeAddForBranch(cfg.projectRoot, req.checkoutBranch);
        cwd = wt.path;
        worktreeBranch = wt.branch;
        createdWorktree = { projectRoot: cfg.projectRoot, path: wt.path, branch: wt.branch, createdBranch: false };
      }
    } else if (cfg.useWorktree) {
      // A folder with no repository cannot host a worktree. The request loses its isolation rather
      // than the session: the dialog disables the toggle, but a spawned agent's `use_worktree`
      // can still ask for it on a plain folder.
      if (await gitRoot(cfg.projectRoot)) {
        // The request comes from the renderer or a spawned agent; a prefix git cannot take is refused
        // here rather than surfacing as a `git worktree add` failure.
        const branchPrefix = cfg.branchPrefix === undefined ? undefined : normalizeBranchPrefix(cfg.branchPrefix);
        if (cfg.branchPrefix !== undefined && !branchPrefix) throw new Error(`Invalid branch prefix: ${cfg.branchPrefix}`);
        if (branchPrefix) cfg = { ...cfg, branchPrefix };
        // A leading `-` would reach `git worktree add` as an option, so the base is a plain ref name.
        if (req.worktreeBase !== undefined && !/^[\w][\w./-]*$/.test(req.worktreeBase)) throw new Error('Invalid base branch');
        // A name the dialog sent (typed, or suggested from the prompt) and a title the user wrote are
        // used word for word; a first prompt names the branch by its intent, filler words dropped,
        // rather than by its first characters.
        const typed = req.worktreeName?.trim() || req.title?.trim();
        const prompt = req.initialPrompt?.trim();
        const name = typed ? branchSlug(typed) : prompt ? branchNameFromText(prompt) : slugify(id);
        const wt = await createWorktree(cfg.projectRoot, name, { branchPrefix, startPoint: req.worktreeBase, confineTo });
        cwd = wt.path;
        worktreeBranch = wt.branch;
        createdWorktree = { projectRoot: cfg.projectRoot, path: wt.path, branch: wt.branch, createdBranch: true };
      } else {
        cfg = { ...cfg, useWorktree: false };
        this.deps.log('warn', `[${id}] worktree isolation skipped: ${cfg.projectRoot} is not a git repository`);
      }
    }
    const s = this.settings();
    const objective = req.goal?.trim() ?? '';
    const chosenTitle = req.title?.trim();
    let meta: SessionMeta;
    try {
      // A session created with a goal on a harness that owns `/goal` belongs to the harness: the
      // objective is sent to it as a command and the app sets no goal state (see shared/goal-driver.ts).
      const nativeGoal = objective ? await this.goals.harnessGoal(cfg.harness) : null;
      // The objective names the session whoever runs the goal: on a harness without its own /goal the
      // first message is the app's kickoff prompt, and a title cut from that boilerplate names nothing.
      const titleSeed = req.initialPrompt ?? objective;
      // Only a title the caller chose is the session's real name. A title derived here is a stand-in
      // for one nobody has written yet, so flag it: the first message replaces it with a model's.
      const title = chosenTitle || (titleSeed ? titleFromPrompt(titleSeed) : 'New session');
      const model = cfg.model ?? (sdk ? undefined : s.defaultModelByHarness[cfg.harness]);
      meta = {
        id,
        ...(controlCreation ? { controlCreation } : {}),
        ...(bot ? { bot } : {}),
        title,
        titleIsPlaceholder: chosenTitle ? undefined : true,
        titleIsAutomatic: !chosenTitle,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        config: { ...cfg, model },
        cwd,
        worktreeBranch,
        status: 'idle',
        harnessRef: {},
        usage: emptyUsage(),
        activeModel: model,
        activeEffort: cfg.effort ?? undefined,
        fastModeStatus: { state: cfg.fastMode ? 'requested' : 'off' },
        queued: 0
      };
      seedSessionPreamble(meta);
      if (this.deps.knowledgeDigest && bot?.role !== 'chat' && bot?.role !== 'review' && this.settings().knowledge?.prime !== false) await this.preamble.primeKnowledge(meta);
      if (nativeGoal) {
        meta.nativeGoal = nativeGoal;
      } else if (objective) {
        meta.goal = {
          objective,
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          iterations: 0,
          maxIterations: s.goalDefaults.maxIterations,
          autoContinue: s.goalDefaults.autoContinue
        };
      }
      this.pendingMerges.set(meta, new Map());
      await this.deps.store.upsert(meta);
    } catch (error) {
      if (createdWorktree) await this.rollbackCreatedWorktree(id, createdWorktree);
      throw error;
    }
    this.deps.log('info', `[${id}] session created: harness=${cfg.harness} model=${describeModel(meta.activeModel)} permissions=${cfg.permissionMode} cwd=${cwd}${worktreeBranch ? ` worktree=${worktreeBranch}` : ''}${meta.goal ? ' goal=yes' : ''}${meta.nativeGoal ? ` native-goal=${meta.nativeGoal}` : ''}`);
    if (sharedWithSession) {
      this.deps.diagnostics?.emit({
        level: 'info',
        subsystem: 'worktree',
        event: 'worktree.shared_checkout',
        sessionId: id,
        ok: true,
        meta: { cwd, branch: worktreeBranch ?? null, otherSessionId: sharedWithSession.id }
      });
      if (!bot) {
        this.note(id, `Sharing worktree ${cwd} with "${sharedWithSession.title}". Concurrent writes require confirmation.`, 'info');
      }
    }
    this.deps.analytics.touchSession(meta);
    if (!bot) {
      const recent = [cfg.projectRoot, ...s.recentProjects.filter((p) => p !== cfg.projectRoot)].slice(0, 12);
      // The folder keeps its sidebar entry even after its last session is archived or deleted.
      const folders = s.folders.includes(cfg.projectRoot) ? s.folders : [...s.folders, cfg.projectRoot];
      await this.deps.settings.update({ recentProjects: recent, folders });
    }
    if (shared) {
      // Like a regular first prompt, Start returns the created session while its first turn starts.
      // Reserve through the same admission path before exposing the session to the renderer.
      let recorded = false;
      void this.dispatchSharedSkill(id, shared.text, shared.resolve, shared.revision, () => { recorded = true; })
        .catch((e) => {
          // Keep the typed request available to copy back into Composer. This is neither a
          // Shared skill receipt nor a second send, including after ambiguous transport errors.
          if (!recorded && this.get(id) === meta) {
            const ts = Date.now();
            this.emit(id, { type: 'item.upsert', item: {
              id: shortId('u_'), kind: 'user', ts, text: shared.text, userInput: measureUserInput(id, shared.text)
            } });
            this.recordDirectUserActivity(meta, ts);
          }
          this.emit(id, { type: 'error', message: errorMessage(e) });
        });
      this.pushSessions();
      return meta;
    }
    this.pushSessions();
    const promptText = req.initialPrompt?.trim() ?? '';
    const initialImages = req.initialImages?.length ? req.initialImages : undefined;
    const initialFiles = req.initialFiles?.length ? req.initialFiles : undefined;
    const override = req.overrideWriterLease ? { overrideWriterLease: true } : {};
    if (meta.nativeGoal) {
      // A slash command has to open its message, so the objective rides along as its argument. The
      // harness's own goal takes it from there — no kickoff prompt, no app-side continuation.
      if (!chosenTitle) this.scheduleLlmTitle(id, { prompt: promptText || objective });
      void this.sendAs(id, { text: `/${meta.nativeGoal} ${objective}`, ...override }, 'user', '').catch((e) => this.emit(id, { type: 'error', message: errorMessage(e) }));
      if (promptText || initialImages || initialFiles) {
        void this.send(id, { text: promptText, images: initialImages, files: initialFiles, ...override }).catch((e) => this.emit(id, { type: 'error', message: errorMessage(e) }));
      }
    } else if (promptText || initialImages || initialFiles) {
      // A user-supplied title stands; otherwise the prompt-derived one is only a placeholder
      // until the LLM title call lands.
      if (!chosenTitle && promptText) this.scheduleLlmTitle(id, { prompt: promptText });
      const prompt = meta.goal && promptText ? `${promptText}\n\nActive goal: ${meta.goal.objective}` : promptText;
      void this.sendAs(id, { text: prompt, images: initialImages, files: initialFiles, ...override }, 'user', promptText).catch((e) => this.emit(id, { type: 'error', message: errorMessage(e) }));
    } else if (meta.goal) {
      void this.sendAs(id, { text: this.goals.kickoffPrompt(meta.goal), ...override }, 'goal').catch((e) => this.emit(id, { type: 'error', message: errorMessage(e) }));
    }
    return meta;
  }

  async delete(id: string, removeWt = false): Promise<void> {
    this.assertNotBotOwned(id);
    if (await this.deleteOne(id, removeWt)) this.pushSessions();
  }

  /**
   * Deletes several sessions as one operation — removing a project folder from the app takes its
   * whole session list with it. The list is pushed once, at the end, so the renderer sees a single
   * departure and picks one replacement selection instead of hopping through the doomed rows.
   */
  async deleteMany(ids: string[]): Promise<number> {
    let removed = 0;
    for (const id of ids) {
      if (this.get(id)?.bot) continue;
      const removeWt = !!this.get(id)?.worktreeBranch;
      if (await this.deleteOne(id, removeWt)) removed++;
    }
    if (removed) this.pushSessions();
    return removed;
  }

  /** The delete itself, without the list push; resolves false when the id is already gone. */
  private async deleteOne(id: string, removeWt: boolean): Promise<boolean> {
    return this.withoutControlled(id, () => this.deleteUncontrolled(id, removeWt));
  }

  private async deleteUncontrolled(id: string, removeWt: boolean): Promise<boolean> {
    const meta = this.get(id);
    if (!meta) return false;
    const t0 = Date.now();
    await this.stop(id);
    this.leases.release(id, 'delete');
    await this.cleanSessionTemp(id);
    await this.preserveUserInputs(meta, await this.deps.store.readTranscript(id));
    this.cancelPersist(id);
    this.gitState.cancel(id);
    this.titleAttempts.delete(id);
    this.titleInFlight.delete(id);
    this.unprovenDisposals.delete(id);
    const tStop = Date.now();
    if (meta.worktreeBranch && removeWt) {
      try {
        await forceDropWorktree({
          projectRoot: meta.config.projectRoot,
          wtPath: meta.cwd,
          branch: meta.worktreeBranch,
          label: meta.title,
          sessionId: id,
          recordRestorePoint: this.deps.recordRestorePoint,
          diagnostics: this.deps.diagnostics,
          log: this.deps.log
        });
      } catch (e) {
        this.deps.log('warn', `[${id}] worktree removal failed: ${errorMessage(e)}`);
      }
    }
    const tWorktree = Date.now();
    await this.deps.store.remove(id);
    await this.cleanupRoutines(id);
    const tStore = Date.now();
    this.deps.log('info', `[${id}] session deleted (${meta.config.harness}, "${meta.title.slice(0, 60)}")${meta.worktreeBranch ? `; worktree ${meta.worktreeBranch} ${removeWt ? 'removed' : 'kept'}` : ''}`);
    if (tStore - t0 >= 1000) this.deps.log('warn', `slow session delete ${id}: stop ${tStop - t0}ms, worktree ${tWorktree - tStop}ms, store ${tStore - tWorktree}ms`);
    return true;
  }

  async patch(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    return this.withoutControlled(id, () => this.patchUncontrolled(id, patch));
  }

  private async patchUncontrolled(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    if ('controlCreation' in patch || 'bot' in patch) throw new Error('Session ownership is host-owned');
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (patch.config && patch.config.harness !== meta.config.harness) throw new Error('Use Switch harness to change a session’s harness.');
    if (patch.config && patch.config.piRuntime !== meta.config.piRuntime) throw new Error('Pi runtime cannot be changed after session creation');
    // A rename is the user naming the session: no title model may overwrite it afterwards.
    const named = patch.title !== undefined ? { titleIsPlaceholder: undefined, titleIsAutomatic: false } : {};
    Object.assign(meta, patch, named, { updatedAt: Date.now() });
    await this.deps.store.upsert(meta);
    this.pushSessions();
    return meta;
  }

  /**
   * Pins a session to the top of its folder; the first pin sits on top, later pins below it.
   * Pin state must not bump updatedAt: the unpinned section orders by it, and pinning or
   * reordering pins must not reshuffle the rest of the list.
   */
  async setPinned(id: string, pinned: boolean): Promise<SessionMeta> {
    this.assertNotHousekeeping(id);
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (pinned) {
      meta.pinned = true;
      meta.pinnedAt = Date.now();
    } else {
      meta.pinned = undefined;
      delete meta.pinnedAt;
    }
    await this.deps.store.upsert(meta);
    this.pushSessions();
    return meta;
  }

  /**
   * The session counted as viewed: clears "done · not viewed" and stamps the view for the activity
   * tray's Recent list. Like pinning, it must not bump updatedAt — viewing must not reorder rows.
   */
  async markViewed(id: string): Promise<SessionMeta> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    // Every return to the window re-views what is on screen. With no mark to clear and a fresh
    // stamp, Recent's order would not change: skip rewriting the index and broadcasting the list.
    if (meta.unseenAt === undefined && meta.lastViewedAt !== undefined && Date.now() - meta.lastViewedAt < VIEW_STAMP_REFRESH_MS) return meta;
    const before = { unseenAt: meta.unseenAt, unseenFailed: meta.unseenFailed, lastViewedAt: meta.lastViewedAt };
    delete meta.unseenAt;
    delete meta.unseenFailed;
    meta.lastViewedAt = Date.now();
    try {
      await this.deps.store.upsert(meta);
    } catch (e) {
      // Disk still has the mark; keep memory agreeing with it so the next view retries.
      Object.assign(meta, before);
      throw e;
    }
    this.pushSessions();
    return meta;
  }

  /** Persists a pinned-section drag reorder: ids in display order get ascending pin stamps. */
  async setPinOrder(ids: string[]): Promise<void> {
    let changed = false;
    for (let i = 0; i < ids.length; i++) {
      const meta = this.get(ids[i]);
      if (!meta || !meta.pinned) continue;
      // Small ordinals keep future pins (stamped with Date.now()) below the reordered section.
      const pinnedAt = i + 1;
      if (meta.pinnedAt === pinnedAt) continue;
      meta.pinnedAt = pinnedAt;
      await this.deps.store.upsert(meta);
      changed = true;
    }
    if (changed) this.pushSessions();
  }

  /** Housekeeping must not stop a harness or acknowledge an unproven workspace writer. */
  canHousekeep(id: string): boolean {
    return !this.housekeepArchives.has(id) && this.housekeepIdle(id);
  }

  private housekeepIdle(id: string): boolean {
    const meta = this.get(id);
    if (!meta || meta.bot || meta.archived || meta.pinned || hasOngoingWork(meta) || this.configDispatches.has(id) || this.sharedSkillAdmissions.has(id) || this.persistTimers.has(id) ||
        this.fastModeUpdates.has(id) || this.antigravityModeUpdates.has(id) || this.harnessSwitches.has(id)) return false;
    const activity = this.activity(id);
    return !activity.active && activity.quiescent;
  }

  assertNotHousekeeping(id: string): void {
    if (this.housekeepArchives.has(id)) throw new Error('This session is being archived by Housekeep.');
  }

  /** A reservation covers the async verification and removal. This path never uses legacy worktree
   * fallback cleanup. `prepare` returns whether it verified a worktree removal. */
  async archiveForHousekeep(id: string, prepare: (assertIdle: () => void) => Promise<boolean>): Promise<boolean> {
    const assertIdle = () => {
      if (!this.housekeepIdle(id)) throw new Error('Session is no longer idle or eligible.');
    };
    this.assertNotHousekeeping(id);
    assertIdle();
    this.housekeepArchives.add(id);
    try {
      const removed = await prepare(assertIdle);
      assertIdle();
      const meta = this.get(id)!;
      const before = { archived: meta.archived, updatedAt: meta.updatedAt };
      // Keep the same object: other session bookkeeping can have a reference to the live row.
      Object.assign(meta, { archived: true, updatedAt: Date.now() });
      try {
        await this.deps.store.upsert(meta);
      } catch (error) {
        // upsert sets the in-memory row before writing the index. Restore the visible state on failure.
        Object.assign(meta, before);
        throw new Error(removed ? 'Worktree removed; the session archive could not be saved. Its branch is retained.' : 'The session archive could not be saved.', { cause: error });
      }
      await this.cleanupRoutines(id);
      this.leases.release(id, 'housekeep');
      void this.cleanSessionTemp(id);
      this.deps.log('info', `[${id}] session archived by Housekeep${removed ? ' (worktree removed)' : ''}`);
      this.pushSessions();
      this.scheduleTranscriptCompaction(id, 'archive');
      void this.deps.store.pruneArchivedPiLogs?.(id, meta.harnessRef.piSessionFile).catch((e) =>
        this.deps.log('debug', `[${id}] archived pi log cleanup skipped: ${errorMessage(e)}`)
      );
      return removed;
    } finally {
      this.housekeepArchives.delete(id);
    }
  }

  /** Archives a session; with `removeWt` it also deletes the worktree (the branch is kept so unarchive can restore it). */
  async setArchived(id: string, archived: boolean, removeWt = false, forceWt = false): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.withoutControlled(id, () => this.archiveUncontrolled(id, archived, removeWt, forceWt));
  }

  private async archiveUncontrolled(id: string, archived: boolean, removeWt: boolean, forceWt: boolean): Promise<SessionMeta> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (archived) {
      // An archived session leaves the sidebar, so nothing of it may keep running: stop the harness
      // (and everything it spawned) whether or not the worktree is being removed. Unarchiving starts
      // it again on the next send.
      await this.stop(id);
      this.leases.release(id, 'archive');
      await this.cleanSessionTemp(id);
      if (removeWt && meta.worktreeBranch) {
        // Non-force by default: a worktree with uncommitted changes is refused (WorktreeDirtyError);
        // the renderer confirms discarding and retries with forceWorktree, which preserves a 30-day
        // Git restore point before force-removing.
        if (forceWt) {
          await forceDropWorktree({
            projectRoot: meta.config.projectRoot,
            wtPath: meta.cwd,
            branch: meta.worktreeBranch,
            label: meta.title,
            sessionId: id,
            recordRestorePoint: this.deps.recordRestorePoint,
            diagnostics: this.deps.diagnostics,
            log: this.deps.log
          });
        } else {
          await removeWorktree(meta.config.projectRoot, meta.cwd, { force: false });
        }
      }
    }
    if (!archived && meta.worktreeBranch) {
      // The worktree may have been removed while archived; recreate it so the session can start again.
      try {
        await restoreWorktree(meta.config.projectRoot, meta.cwd, meta.worktreeBranch);
      } catch (e) {
        this.deps.log('warn', `[${id}] worktree restore failed: ${errorMessage(e)}`);
      }
    }
    this.deps.log('info', `[${id}] session ${archived ? 'archived' : 'unarchived'}${archived && removeWt && meta.worktreeBranch ? ` (worktree removed${forceWt ? ', forced' : ''})` : ''}`);
    // Retry while still archived so a stale routine cannot fire during a successful cleanup.
    if (!archived && meta.archived) await this.cleanupRoutines(id);
    const updated = await this.patch(id, { archived });
    if (archived) {
      await this.cleanupRoutines(id);
      this.scheduleTranscriptCompaction(id, 'archive');
      void this.deps.store.pruneArchivedPiLogs?.(id, updated.harnessRef.piSessionFile).catch((e) =>
        this.deps.log('debug', `[${id}] archived pi log cleanup skipped: ${errorMessage(e)}`)
      );
    }
    return updated;
  }

  private async cleanupRoutines(id: string): Promise<void> {
    try { await this.deps.routines?.removeForSession(id); }
    catch (error) {
      // Deleted and archived sessions remain ineligible even if routine storage is unavailable.
      this.deps.log('warn', `[${id}] could not remove routines: ${errorMessage(error)}`);
    }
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
    return this.deps.store.readHousekeepTranscript(id);
  }

  /** The transcript plus the event-sequence floor its live overlay reflects. A reader that keeps
   *  the floor beside the snapshot and applies only later events can neither double the text the
   *  snapshot already has nor lose an event the snapshot missed. */
  async transcriptSnapshot(id: string): Promise<{ items: TranscriptItem[]; seq: number }> {
    if (!this.get(id)) throw new Error('Session not found');
    const beforeActive = this.active.get(id);
    const beforeSeq = this.seq;
    const prefixBytes = beforeActive?.transcriptPrefixBytes;
    const history = prefixBytes && { prefixBytes, ids: new Set<string>() };
    const stored = await this.deps.store.readTranscript(id, history);
    const active = this.active.get(id);
    // A persisted answer still marked streaming is a checkpoint from a run that ended before it
    // finished (a crash, or an older build); only the live copy can still be streaming.
    const live = active?.liveItems;
    const items = stored.map((i) => (i.kind === 'assistant' && i.streaming && !live?.has(i.id) ? { ...i, streaming: false } : i));
    if (!active || active !== beforeActive || active.transcriptPrefixBytes !== prefixBytes) {
      // No live overlay to vouch for the window, or the session was replaced mid-read: fall back
      // to the counter from before the read, so every event during it is replayed rather than
      // dropped. Replaying an item the snapshot already holds replaces it in place.
      return { items, seq: beforeSeq };
    }
    // Overlay in-memory streaming state. The live item is copied, not aliased: a snapshot's items
    // must stay frozen at `seq`, while later deltas keep mutating the live map in place. Copying
    // it and reading the counter happen in one synchronous block, so everything at or before `seq`
    // is in `items` and nothing after it is.
    const firstUpserts = active.firstUpsertSeq;
    if (!firstUpserts?.size) return { items, seq: this.seq };
    // Preserve the disk order of history from before this runtime. For its live items, use
    // first-upsert order even after a checkpoint lands; disk order reflects first write instead.
    const ordered: TranscriptItem[] = [];
    for (const item of items) {
      const current = active.liveItems.get(item.id);
      if (!current || history?.ids.has(item.id)) ordered.push(current ? { ...current } : item);
    }
    for (const id of firstUpserts.keys()) {
      if (history?.ids.has(id)) continue;
      const item = active.liveItems.get(id);
      if (item) ordered.push({ ...item });
    }
    return { items: ordered, seq: this.seq };
  }

  /**
   * Serves one transcript page via the disposable byte-offset index without reading or decoding
   * historical items outside the requested window, while preserving live overlay and `seq` floor.
   */
  async transcriptPage(
    id: string,
    request: { start?: unknown; end?: unknown; limit?: unknown }
  ): Promise<TranscriptPage & { seq: number }> {
    if (!this.get(id)) throw new Error('Session not found');
    const beforeActive = this.active.get(id);
    const beforeSeq = this.seq;
    const prefixBytesPromise = beforeActive?.transcriptPrefixBytes;
    const diskIndex = await this.deps.store.getTranscriptIndex(id);
    const prefixBytes = prefixBytesPromise ? await prefixBytesPromise : undefined;
    const prefixIds =
      diskIndex && prefixBytes !== undefined
        ? await this.deps.store.readTranscriptPrefixIds(id, diskIndex, prefixBytes)
        : undefined;
    const active = this.active.get(id);
    const live = active?.liveItems;
    const activeStable = !!active && active === beforeActive && active.transcriptPrefixBytes === prefixBytesPromise;
    const firstUpserts = activeStable ? active.firstUpsertSeq : undefined;

    if (!activeStable || !firstUpserts?.size) {
      const seq = activeStable ? this.seq : beforeSeq;
      if (!diskIndex || diskIndex.orderedIds.length === 0) return { items: [], start: 0, total: 0, seq };
      const { start, end, total } = resolvePageBounds(diskIndex.orderedIds.length, request);
      if (start >= end) return { items: [], start, total, seq };
      const raw = await this.deps.store.readTranscriptSpans(id, diskIndex.spans.slice(start, end));
      const settled = raw.map((item) => (item.kind === 'assistant' && item.streaming && !live?.has(item.id) ? { ...item, streaming: false } : item));
      return { ...finalizeTranscriptPage(settled, start, total), seq };
    }

    // Build logical slot descriptors without reading disk items outside the requested window.
    type Slot = { kind: 'disk'; span: ByteSpan } | { kind: 'live'; item: TranscriptItem };
    const slots: Slot[] = [];
    if (diskIndex) {
      for (let i = 0; i < diskIndex.orderedIds.length; i++) {
        const itemId = diskIndex.orderedIds[i];
        const span = diskIndex.spans[i];
        if (!itemId || !span) continue;
        const current = active.liveItems.get(itemId);
        if (!current) {
          slots.push({ kind: 'disk', span });
        } else if (prefixIds?.has(itemId)) {
          slots.push({ kind: 'live', item: { ...current } });
        }
      }
    }
    for (const liveId of firstUpserts.keys()) {
      if (prefixIds?.has(liveId)) continue;
      const current = active.liveItems.get(liveId);
      if (current) slots.push({ kind: 'live', item: { ...current } });
    }
    const seq = this.seq;
    const { start, end, total } = resolvePageBounds(slots.length, request);
    if (start >= end) return { items: [], start, total, seq };

    const slice = slots.slice(start, end);
    const diskPositions: number[] = [];
    const diskSpans: ByteSpan[] = [];
    for (let i = 0; i < slice.length; i++) {
      const slot = slice[i];
      if (slot?.kind === 'disk') {
        diskPositions.push(i);
        diskSpans.push(slot.span);
      }
    }
    const loadedDisk = diskSpans.length ? await this.deps.store.readTranscriptSpans(id, diskSpans) : [];
    const windowItems: TranscriptItem[] = [];
    for (let i = 0; i < slice.length; i++) {
      const slot = slice[i];
      if (slot?.kind === 'live') windowItems[i] = slot.item;
    }
    for (let i = 0; i < diskPositions.length; i++) {
      const pos = diskPositions[i];
      const item = loadedDisk[i];
      if (pos === undefined || !item) continue;
      windowItems[pos] = item.kind === 'assistant' && item.streaming && !live?.has(item.id) ? { ...item, streaming: false } : item;
    }
    return { ...finalizeTranscriptPage(windowItems, start, total), seq };
  }

  private buildContext(meta: SessionMeta, id: string, current = () => true, runtime?: () => ActiveSession): HarnessContext {
    const store = this.deps.store;
    const sessionDir = store.sessionDir(id);
    // A runtime always reads the live session: a permission mode tightened after start must still
    // govern the approvals it raises while it shuts down.
    const session = () => this.get(id) ?? meta;
    const readCachedCodex = this.deps.cachedCodexModels;
    const conversationOnly = meta.bot?.role === 'chat';
    const review = meta.bot?.role === 'review' ? this.deps.bots?.review?.(meta) : undefined;
    if (meta.bot?.role === 'review' && !review) throw new Error('This review is over.');
    // No other adapter knows the gate.
    if (review && meta.config.harness !== 'claude') throw new Error('This harness can’t keep a reviewer inside its copy.');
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
            mergeEndpoint: () => this.mergeGateway.open(id, available, (input, connected) => this.postMergeRequest(id, input, 'tool', connected)),
            memoryServerPath: this.deps.memoryServerPath,
            memoryUserData: this.deps.memoryUserData,
            memoryGateway: (sessionId) => available() ? this.deps.memoryGateway?.(sessionId) ?? null : null,
            ...(this.deps.hubServers ? { hubServers: this.deps.hubServers } : {}),
            log: (level, message) => this.deps.log(level, `[${id}] ${message}`)
          }
        );
        if (!available()) throw new Error('Session runtime is no longer current');
        // A job's bot asks for the merge, in its own conversation.
        return m.bot ? servers.filter(({ def }) => def.id !== 'vocs-merge') : servers;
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
        if (meta.bot && 'queued' in patch) patch = { ...patch, queued: (conversationOnly ? 0 : patch.queued ?? 0) + (this.held.get(id)?.length ?? 0) };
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
        this.pushSessions();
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
    const current = () => this.runtimeSeq.get(id) === seq && !this.fencedRuntimes.has(active);
    const live = () => current() && !active.tearingDown;
    const ctx = this.buildContext(meta, id, current, () => active);
    // Every adapter call runs as this session, so whatever the harness spawns (its CLI, MCP servers,
    // tool shells) is attributed to it in the Processes panel.
    const adapter = ownedAdapter(createAdapter(meta.config.harness, ctx), { sessionId: id });
    const active: ActiveSession = {
      adapter,
      ...(meta.bot?.role === 'chat' ? { botRevision: this.deps.bots?.revision(meta) } : {}),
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
    const controlled = this.controlled.get(id);
    if (controlled) controlled.runtime = active;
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
      const turn = this.controlled.get(id);
      if (turn?.runtime === active) {
        try { turn.startAllowed(); } catch (error) { throw new ControlledStartRefused(errorMessage(error)); }
      }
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

  async send(id: string, input: UserInput): Promise<void> {
    return this.sendAs(id, input, 'user');
  }

  /** Explicit desktop-owner invocation. Reserve the turn before any filesystem wait. */
  async sendSharedSkill(id: string, text: string, resolve: SharedSkillResolver, expected?: string): Promise<void> {
    return this.dispatchSharedSkill(id, text, resolve, expected);
  }

  private async dispatchSharedSkill(
    id: string, text: string, resolve: SharedSkillResolver, expected?: string, onRecorded?: () => void
  ): Promise<void> {
    const command = parseSharedSkillCommand(text);
    if (!command) throw new Error('Use /skill <name> [task].');
    this.assertNotControlled(id);
    const session = this.get(id);
    if (!session) throw new Error('Session not found');
    if (!sharedSkillSupported(session.config.harness)) throw new Error('This harness does not support Shared skills.');
    if (session.bot) throw new Error('Shared skills are not available in a bot’s sessions.');
    const identity = (m: SessionMeta) => JSON.stringify([m.cwd, m.config.projectRoot, m.config.harness, m.config.permissionMode]);
    const original = identity(session);
    const assertIdle = () => {
      const active = this.active.get(id);
      if (this.get(id) !== session || identity(session) !== original || this.housekeepArchives.has(id) ||
          session.archived || session.controlCreation || session.goal?.status === 'active' || session.nativeGoal ||
          active?.pendingGoalKickoff || active?.goalContinuationTimer || active?.deferredGoalContinuation || active?.sharedSkillTurn ||
          hasOngoingWork(session) || this.antigravityModeUpdates.has(id) || this.fastModeUpdates.has(id) ||
          !this.activity(id).quiescent || ['starting', 'running', 'awaiting'].includes(session.status)) {
        throw new Error('Shared skills require an idle desktop session with no active Goal.');
      }
    };
    if (this.configDispatches.has(id)) throw new Error('Wait for the current session operation to finish.');
    assertIdle();
    const lease = { canceled: false };
    this.sharedSkillAdmissions.set(id, lease);
    const assertCurrent = () => {
      if (lease.canceled) throw new Error('Shared skill stopped before sending.');
      assertIdle();
    };
    try {
      const { receipt, content } = await resolve(command.name);
      if (expected && receipt.revision !== expected) throw new Error('The selected Shared skill revision changed. Select it again before sending.');
      assertCurrent();
      await this.acquireTurnLease(session);
      const itemId = shortId('u_');
      try {
        await this.dispatchInput(id, {
          text: `Shared skill instructions (${receipt.name}):\n\n${content}\n\nUser's task:\n${command.args || '(No additional task specified.)'}`,
          mode: 'now', transcriptItemId: itemId
        }, {
          assertCurrent,
          beforeSend: async () => {
            assertCurrent();
            // Recheck review and file identity after startup/preamble, but send the original
            // captured body, not a harness-native lookup (which may be repo-first).
            if ((await resolve(command.name)).receipt.revision !== receipt.revision) {
              throw new Error('Shared skill changed before sending. Review it and send again.');
            }
            assertCurrent();
          },
          record: (active) => {
            active.sharedSkillTurn = true;
            const ts = Date.now();
            this.emit(id, { type: 'item.upsert', item: { id: itemId, kind: 'user', ts, text, queuedAs: 'now', sharedSkill: receipt, userInput: measureUserInput(id, text) } });
            onRecorded?.();
            this.recordDirectUserActivity(session, ts);
            this.schedulePersist(session);
            this.pushSessions();
          }
        });
      } catch (error) {
        this.releaseLeaseIfIdle(id, 'shared_skill_failed');
        throw error;
      }
    } finally {
      this.sharedSkillAdmissions.delete(id);
    }
  }

  private assertNotSwitchingHarness(id: string): void {
    if (this.harnessSwitches.has(id)) throw new Error('Wait for the harness switch to finish.');
  }

  private assertNotControlled(id: string): void {
    this.assertNotHousekeeping(id);
    this.assertNotSwitchingHarness(id);
    if (this.controlled.has(id)) throw new Error('Session is busy with a controlled turn');
    if (this.sharedSkillAdmissions.has(id)) throw new Error('A Shared skill is being sent in this session.');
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
        this.releaseHeld(id);
      }
    }
  }

  /** Internal desktop boundary, not a generic IPC method. Each admission gets a fresh runtime:
   * the normalized protocol has a running transition and terminal turn item, not a provider turn
   * ID on every delta. Reusing an earlier runtime would misattribute its late terminal events. */
  async runControlled(id: string, input: { text: string }, control: { operationId: string; inputId: string; beforeStart: () => Promise<void>; startAllowed: () => void; beforeDispatch: () => Promise<void> }): Promise<ControlledTurnResult> {
    this.assertNotControlled(id);
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (meta.config.harness === 'antigravity') throw new Error('Antigravity sessions are driven by direct user prompts.');
    assertRunnableHarness(meta.config.harness);
    if (!input.text.trim() || /^\s*\//.test(input.text)) throw new Error('Controlled input must be a nonempty text turn, not a harness command');
    if (!control.operationId || !/^[A-Za-z0-9_-]+$/.test(control.inputId)) throw new Error('Invalid control identity');
    const previous = this.active.get(id);
    const activity = this.activity(id);
    if (meta.archived || meta.goal?.status === 'active' || meta.nativeGoal || previous?.goalContinuationTimer || previous?.pendingGoalKickoff ||
        this.configDispatches.has(id) || this.fastModeUpdates.has(id) || previous?.starting || activity.turn || activity.tools || activity.nativeChildren ||
        activity.approvals || activity.queued || activity.tearingDown || activity.uncertain || previous?.adapter.workspaceWriterState?.() === 'active' ||
        meta.status === 'starting' || meta.status === 'awaiting' || meta.status === 'running' && !activity.compacting) {
      throw new Error('Session is busy or its activity is unproven');
    }
    const lease: ControlledTurn = {
      operationId: control.operationId, inputId: control.inputId, runtimeId: shortId('runtime_'),
      dispatched: false, started: false, canceled: false, uncertain: false, outputIds: new Set(),
      ended: deferred<void>(), writes: new Set(), writeFailed: false, startAllowed: control.startAllowed,
    };
    // This reservation precedes the very first await; ordinary send/steer/queue cannot slip in.
    this.controlled.set(id, lease);
    // The configuration a runtime would start with. The reservation refuses desktop edits; this
    // also catches any other path, so the authorization below stays about what actually starts.
    const authorized = (m: SessionMeta | undefined) => m && JSON.stringify([m.cwd, m.config.projectRoot, m.config.harness, m.config.permissionMode]);
    const reserved = authorized(meta);
    // True only between start authorization and runtime construction: the window startAllowed guards.
    let startAuthorized = false;
    const assertCurrent = () => {
      if (lease.canceled || this.controlled.get(id) !== lease) throw new Error('Controlled turn was canceled before dispatch');
      if (lease.uncertain) throw new Error('Controlled runtime activity is unproven');
      if (lease.runtime && (this.active.get(id) !== lease.runtime || lease.runtime.tearingDown || lease.runtime.uncertain)) throw new Error('Controlled runtime is no longer current');
      if (authorized(this.get(id)) !== reserved) throw new Error('Controlled session configuration changed');
      if (startAuthorized) lease.startAllowed();
    };
    try {
      if (previous?.compactionInFlight) await previous.compactionInFlight;
      assertCurrent();
      if (previous) {
        this.fencedRuntimes.add(previous);
        await this.disposeRuntime(id, previous, 'idle');
        if (this.retiring.get(id)?.size || this.activity(id).uncertain) throw new Error('Previous runtime disposal is unproven');
      }
      assertCurrent();
      const existingItems = await this.deps.store.readTranscript(id);
      if (existingItems.some((item) => item.id === control.inputId)) throw new Error('Controlled input identity is already present');
      // Authorize the reserved configuration last before a runtime is constructed. Starting one can
      // spawn CLI and MCP processes, so the dispatch check below cannot be the first gate; the
      // synchronous check repeats immediately before the adapter starts (see ensureActive).
      await control.beforeStart();
      startAuthorized = true;
      assertCurrent();
      await this.acquireTurnLease(meta);
      const active = await this.ensureActive(id).finally(() => { startAuthorized = false; });
      assertCurrent();
      if (active.compactionInFlight) await active.compactionInFlight;
      assertCurrent();
      if (active.adapter.busy || active.turnPending || active.approvals.size || meta.queued || this.get(id)?.goal?.status === 'active' ||
          [...active.nativeChildren.values()].some((child) => child.running) || active.adapter.workspaceWriterState?.() === 'unknown') throw new Error('Controlled runtime is not idle');
      const prepared = await this.preamble.prepare(id, { text: input.text, transcriptItemId: control.inputId });
      assertCurrent();
      this.emit(id, { type: 'item.upsert', item: { id: control.inputId, kind: 'user', ts: Date.now(), text: input.text } });
      await this.controlledBarrier(id, lease);
      let accepted = Promise.resolve();
      const dispatch = async () => {
        assertCurrent();
        // Nothing asynchronous belongs between this grant/intent recheck and adapter dispatch.
        await control.beforeDispatch();
        assertCurrent();
        if (active.adapter.busy || active.turnPending || active.approvals.size || meta.queued ||
            [...active.nativeChildren.values()].some((child) => child.running) || active.adapter.workspaceWriterState?.() === 'unknown') throw new Error('Controlled runtime became busy before dispatch');
        lease.dispatched = true;
        active.turnPending = Symbol();
        try {
          accepted = Promise.resolve(active.adapter.send(prepared)).catch(() => {
            if (this.controlled.get(id) !== lease) return;
            lease.uncertain = true;
            this.endControlled(lease, 'unknown');
          });
        } catch {
          lease.uncertain = true;
          this.endControlled(lease, 'unknown');
        }
      };
      await dispatch();
      // Acceptance is deliberately not completion. Only this runtime's normalized events end it.
      await lease.ended.promise;
      // Some adapters save provider history after emitting their terminal event. Do not fence those
      // writes on the normal completion path; an explicit Stop still need not await a hung send.
      if (lease.turnId && !lease.canceled) await accepted;
      await this.preamble.consume(id);
      const state = this.activity(id);
      // Missing writer tracking cannot certify the absence of child work. This is evidence about
      // an ordinary turn, not adapter certification or proof of tests mentioned in assistant prose.
      if (active.adapter.workspaceWriterState?.() !== 'quiescent' || state.nativeChildren || state.tools || state.approvals || meta.queued || state.uncertain) lease.uncertain = true;
      this.fencedRuntimes.add(active);
      await this.disposeRuntime(id, active, 'idle');
      if (this.retiring.get(id)?.size) lease.uncertain = true;
      await this.stream.flushLive(id, active, true);
      await this.controlledBarrier(id, lease);
      return {
        outcome: lease.uncertain ? 'unknown' : lease.terminal ?? 'unknown',
        inputId: lease.inputId, runtimeId: lease.runtimeId, ...(lease.turnId ? { turnId: lease.turnId } : {}), outputIds: [...lease.outputIds],
      };
    } finally {
      this.leases.release(id, 'controlled_end');
      if (lease.runtime) {
        this.fencedRuntimes.add(lease.runtime);
        if (this.active.get(id) === lease.runtime) await this.disposeRuntime(id, lease.runtime, 'idle');
      }
      if (this.controlled.get(id) === lease) this.controlled.delete(id);
    }
  }

  /** Never interrupts a later desktop turn, even while this operation's result is being saved. */
  async interruptControlled(id: string, operationId: string): Promise<void> {
    const lease = this.controlled.get(id);
    if (!lease || lease.operationId !== operationId || lease.terminal) throw new Error('Controlled operation is no longer active');
    const active = lease.runtime;
    if (active && this.active.get(id) !== active) throw new Error('Controlled runtime is no longer current');
    lease.canceled = true;
    if (!lease.dispatched || !active) return;
    this.cancelApprovals(id, active, 'Interrupted');
    try {
      await active.adapter.interrupt();
    } finally {
      // An interrupt ACK without a normalized terminal event proves no terminal disposition.
      if (!lease.terminal) { lease.uncertain = true; this.endControlled(lease, 'unknown'); }
    }
  }

  private endControlled(lease: ControlledTurn, outcome: ControlledTurnResult['outcome']): void {
    if (lease.terminal) return;
    lease.terminal = outcome;
    lease.ended.resolve();
  }

  private observeControlled(id: string, runtime: ActiveSession, event: SessionEvent): void {
    const lease = this.controlled.get(id);
    if (!lease || lease.runtime !== runtime) return;
    if (!lease.dispatched) {
      if (event.type === 'status' && event.status === 'running' || event.type === 'subagent.run' ||
          event.type === 'item.upsert' && ['assistant', 'tool', 'turn'].includes(event.item.kind)) lease.uncertain = true;
      return;
    }
    if (event.type === 'status' && event.status === 'running') {
      if (lease.terminal) lease.uncertain = true;
      lease.started = true;
    }
    if (event.type === 'item.upsert') {
      const item = event.item;
      if (item.kind === 'turn') {
        if (!lease.started || lease.turnId && lease.turnId !== item.id) lease.uncertain = true;
        lease.turnId ??= item.id;
        this.endControlled(lease, item.status === 'completed' ? 'succeeded' : item.status);
      } else if (item.kind !== 'user') {
        lease.outputIds.add(item.id);
        // A delegation tool without a matching run lifecycle is untracked, even if its tool card
        // says done. Its parent turn ending says nothing about that child.
        if (item.kind === 'tool' && (item.hint === 'agent' || item.runId) && (!item.runId || !runtime.nativeChildren.has(item.runId))) lease.uncertain = true;
      } else if (item.id !== lease.inputId) lease.uncertain = true;
    }
    if (event.type === 'subagent' && !runtime.nativeChildren.has(event.completion.agentId)) lease.uncertain = true;
    if (event.type === 'subagent.run') {
      const previous = runtime.nativeChildren.get(event.run.runId);
      if (!['running', 'completed', 'error', 'stopped', 'interrupted'].includes(event.run.status) ||
          event.run.status !== 'running' && (!previous || previous.startedAt !== event.run.startedAt)) lease.uncertain = true;
    }
    if (event.type === 'status' && (event.status === 'stopped' || event.status === 'error') || event.type === 'error' && event.fatal) {
      lease.uncertain = true;
      this.endControlled(lease, 'unknown');
    }
  }

  /** Keep rejection evidence even though ordinary UI appends intentionally log and recover. */
  private trackControlledWrite(id: string, write: Promise<void>): Promise<void> {
    const lease = this.controlled.get(id);
    if (lease) {
      const observed = write.then(() => undefined, () => { lease.writeFailed = true; });
      lease.writes.add(observed);
      void observed.then(() => lease.writes.delete(observed));
    }
    return write;
  }

  private async controlledBarrier(id: string, lease: ControlledTurn): Promise<void> {
    this.cancelPersist(id);
    const meta = this.get(id);
    if (!meta) throw new Error('Controlled session disappeared');
    while (lease.writes.size) await Promise.all([...lease.writes]);
    if (lease.writeFailed) throw new Error('Controlled turn persistence failed');
    await this.trackControlledWrite(id, this.deps.store.commitTranscript(id, [...(lease.runtime?.liveItems.values() ?? [])]));
    await this.trackControlledWrite(id, this.deps.store.upsert(meta));
    while (lease.writes.size) await Promise.all([...lease.writes]);
    if (lease.writeFailed) throw new Error('Controlled turn persistence failed');
  }

  routineState(id: string, source: 'routine' | 'bot' = 'routine'): RoutineSessionState {
    return this.routineStateDuringDispatch(id, 0, source);
  }

  private routineStateDuringDispatch(id: string, ownDispatches: number, source: SessionSendSource): RoutineSessionState {
    const meta = this.get(id);
    if (!meta || meta.archived) return 'missing';
    if (meta.config.harness === 'native' || meta.config.harness === 'cursor') return 'unsupported';
    if (meta.config.harness === 'antigravity' && !(source === 'bot' && meta.bot?.role === 'job')) return 'unsupported';
    const active = this.active.get(id);
    if (meta.status === 'awaiting' || active?.approvals.size || meta.goal?.status === 'active' || meta.nativeGoal ||
        meta.controlCreation || this.controlled.has(id) || active?.pendingGoalKickoff || active?.goalContinuationTimer || active?.deferredGoalContinuation ||
        active?.sharedSkillTurn || this.sharedSkillAdmissions.has(id) || active?.compactionInFlight || active?.tearingDown || active?.uncertain ||
        this.housekeepArchives.has(id) || this.harnessSwitches.has(id) || this.fastModeUpdates.has(id) || this.antigravityModeUpdates.has(id) ||
        this.retiring.has(id) || this.unprovenDisposals.has(id) || (this.configDispatches.get(id) ?? 0) > ownDispatches) return 'blocked';
    if (!active) return 'stopped';
    // A message being let through now doesn't wait for the ones behind it.
    const queued = meta.bot && ownDispatches ? 0 : meta.queued;
    if (active.starting || active.adapter.busy || active.turnPending || queued || meta.status === 'running' || meta.status === 'starting') {
      // Codex exec rejects busy sends despite advertising queue support in harness metadata.
      return active.adapter.id === 'codex-exec' || !HARNESS_BY_ID[meta.config.harness].capabilities.queue ? 'blocked' : 'busy';
    }
    return 'idle';
  }

  /** Whether what blocks it is over by itself in a moment: compaction, an operation under way, a runtime going away. */
  isPassing(id: string): boolean {
    const active = this.active.get(id);
    return !!active?.compactionInFlight || !!active?.tearingDown || !!this.retiring.get(id)?.size || !!this.configDispatches.get(id) || this.fastModeUpdates.has(id);
  }

  async deliverRoutine(id: string, routine: Pick<Routine, 'id' | 'name' | 'prompt'>, mode: 'now' | 'queue', delivery?: RoutineDelivery): Promise<void> {
    delivery?.signal.throwIfAborted();
    const receipt = { item: { routine: { id: routine.id, name: routine.name } }, label: `Routine "${routine.name}"`, delivery };
    this.assertRoutineDispatch(id, mode, 0, 'routine');
    await this.sendAs(id, { text: routine.prompt, mode }, 'routine', routine.prompt, receipt);
  }

  /** A turn a bot authored, admitted like a routine: never spliced into a turn or an approval. */
  async deliverBot(id: string, text: string, bot: NonNullable<Extract<TranscriptItem, { kind: 'user' }>['bot']>, mode: 'now' | 'queue', delivery?: HostDelivery): Promise<void> {
    delivery?.signal.throwIfAborted();
    this.assertRoutineDispatch(id, mode, 0, 'bot');
    await this.sendAs(id, { text, mode }, 'bot', text, { item: { bot }, label: `${bot.name}'s message`, delivery });
  }

  private assertRoutineDispatch(id: string, mode: UserInput['mode'], ownDispatches: number, source: SessionSendSource): void {
    const state = this.routineStateDuringDispatch(id, ownDispatches, source);
    if (state === 'missing') throw new Error('Session not found or archived.');
    if (state === 'unsupported' || state === 'blocked' || (state === 'busy' && mode !== 'queue')) {
      throw new Error('The session no longer accepts this message.');
    }
  }

  private reportRoutineIdle(id: string): void {
    void this.deps.routines?.onSessionIdle(id).catch((error) => this.deps.log('warn', `[${id}] could not clear pending routines: ${errorMessage(error)}`));
  }

  /**
   * `source` is host provenance, never supplied by a renderer or model. A host-authored send is not a user
   * action: it confers no new authority and must not affect user recency.
   */
  private async sendAs(id: string, input: UserInput, source: SessionSendSource, originalText = input.text, receipt?: HostReceipt): Promise<void> {
    return this.withoutControlled(id, () => this.sendUncontrolled(id, input, source, originalText, receipt));
  }

  private async sendUncontrolled(id: string, input: UserInput, source: SessionSendSource, originalText: string, receipt?: HostReceipt): Promise<void> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (source !== 'bot') this.assertNoReview(id);
    // Cleanup can remove the worktree while its transcript is still open. Reject before
    // recording input so the composer keeps the draft and no harness starts in a stale cwd.
    if (meta.archived && meta.bot?.role === 'job') {
      throw new Error('This job is archived. Its working folder may have been removed. Start a new job from the bot chat and paste your message there.');
    }
    assertRunnableHarness(meta.config.harness);
    const antigravityJob = meta.config.harness === 'antigravity' && source === 'bot' && meta.bot?.role === 'job';
    if (meta.config.harness === 'antigravity' && !antigravityJob && source !== 'user') {
      throw new Error('Antigravity requires direct user prompts or a bot job.');
    }
    if (this.active.get(id)?.sharedSkillTurn) throw new Error('Wait for the Shared skill turn to end before sending another message.');
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    // Enforce single-writer canonical `cwd` lease synchronously before recording user input or
    // starting a harness, keeping the no-attachment path synchronous until dispatch.
    this.acquireTurnLeaseSync(meta, input.overrideWriterLease);
    const itemId = shortId('u_');
    if (source === 'user') this.deps.bots?.typed(meta, { item: itemId, text: input.text });
    const files = input.files?.length ? await retainMessageFiles(this.deps.store.sessionDir(id), input.files).catch((error: unknown) => {
      this.deps.bots?.undelivered(meta, itemId);
      this.releaseLeaseIfIdle(id, 'attachments_failed');
      throw error;
    }) : [];
    // Size and shape only: the prompt itself belongs to the transcript, not the log.
    this.deps.log('debug', `[${id}] user input: ${input.text.length} chars${input.images?.length ? `, ${input.images.length} image(s)` : ''}${files.length ? `, ${files.length} file(s)` : ''}${input.mode ? `, mode=${input.mode}` : ''}`);
    const userItem: TranscriptItem = {
      id: itemId, kind: 'user', ts: Date.now(), text: input.text,
      images: input.images, files: files.length ? files : undefined, queuedAs: input.mode,
      userInput: source === 'user' ? measureUserInput(id, originalText) : undefined,
      ...receipt?.item
    };
    const running = this.active.get(id);
    // A bot's sessions take one message at a time, each as a turn of its own. Handed to a harness in the
    // middle of a turn, nobody could tell when it is read, on whose authority, or whether the session is
    // free: until a turn that starts by itself says its first word, it looks like nothing is going on.
    const waits = !!meta.bot && (
      // Counting this one: another is on its way there already, or being stopped.
      (this.configDispatches.get(id) ?? 0) > 1 || !!this.held.get(id)?.length || !!running && (!!running.starting || running.adapter.busy || !!running.turnPending)
    );
    const mode = waits ? 'now' : input.mode;
    const urgent = input.mode === 'steer';
    if (receipt) {
      // Antigravity ACP has no appInstructions channel. Keep job rules out of the visible receipt.
      const rules = antigravityJob ? this.deps.bots?.instructions(meta) : undefined;
      const text = rules ? `${rules}\n\n${input.text}` : input.text;
      const dispatch = () => this.dispatchInput(id, { ...input, text, mode, transcriptItemId: userItem.id }, undefined, {
        check: () => {
          receipt.delivery?.signal.throwIfAborted();
          this.assertRoutineDispatch(id, mode, 2, source);
        },
        handOff: () => receipt.delivery?.handOff(userItem.id),
        record: () => this.emit(id, { type: 'item.upsert', item: userItem }),
        reportFailure: (error) => this.note(id, `${receipt.label} could not be delivered: ${errorMessage(error)}`, 'warn')
      });
      if (waits) this.hold(id, { item: userItem.id, send: dispatch, urgent });
      else {
        try {
          await dispatch();
        } catch (error) {
          this.releaseLeaseIfIdle(id, 'send_failed');
          throw error;
        }
      }
      return;
    }
    this.emit(id, { type: 'item.upsert', item: userItem });
    // The sidebar orders rows by the user's own last message: stamp it before the harness even
    // starts, so the row moves up on the send rather than on whatever the turn does next.
    if (source === 'user') this.recordDirectUserActivity(meta, userItem.ts);
    // A session named from a dialog prompt or a goal is already carrying a placeholder, and that
    // placeholder is the better one: it was cut from what the user wrote, not from a `/goal …`
    // command the app composed. Keep it on screen and let the model replace it.
    if (isPlaceholderTitle(meta) && input.text.trim()) {
      const placeholder = meta.title === 'New session' ? titleFromPrompt(input.text) : meta.title;
      // A goal kickoff is the app's own prompt; the objective behind it is what names the session.
      const seed = (source === 'goal' && meta.goal?.objective?.trim()) || input.text;
      meta.title = placeholder;
      meta.titleIsPlaceholder = true;
      this.scheduleLlmTitle(id, { prompt: seed });
    }
    this.schedulePersist(meta);
    this.pushSessions();
    const text = promptWithFiles(input.text, files);
    const dispatch = () => this.dispatchUserInput(meta, { ...input, mode, files: undefined, text, transcriptItemId: userItem.id }, input.text.startsWith('/'));
    if (waits) this.hold(id, { item: userItem.id, send: dispatch, urgent });
    else {
      try {
        await dispatch();
      } catch (error) {
        this.releaseLeaseIfIdle(id, 'send_failed');
        throw error;
      }
    }
  }

  /** The transcript keeps what the user typed; a bot also sees where its jobs stand, and a job what the app closed on. From here on the turn is the user's. */
  private async dispatchUserInput(meta: SessionMeta, input: UserInput & { transcriptItemId: string }, command: boolean): Promise<void> {
    const item = input.transcriptItemId;
    const state = meta.bot ? this.deps.bots?.userTurn(meta, { item, withState: !command }) : undefined;
    try {
      await this.dispatchInput(meta.id, state ? { ...input, text: `${state}\n\n${input.text}` } : input, undefined, undefined, () => this.deps.bots?.delivered(meta, item));
    } catch (error) {
      this.deps.bots?.undelivered(meta, item);
      throw error;
    }
  }

  /** An urgent message goes before those that only wait, and ends the turn under way instead of waiting for its end. */
  private hold(id: string, message: HeldMessage): void {
    const held = this.held.get(id) ?? [];
    const at = message.urgent ? held.filter(({ urgent }) => urgent).length : held.length;
    this.held.set(id, [...held.slice(0, at), message, ...held.slice(at)]);
    this.showHeld(id);
    this.cutShort(id);
  }

  /** Ends the turn under way if an urgent message waits. */
  private cutShort(id: string): void {
    if (!this.held.get(id)?.[0]?.urgent || !this.active.get(id)?.adapter.busy) return;
    void this.interrupt(id).catch((error: unknown) => this.deps.log('warn', `[${id}] could not end the turn for a new message: ${errorMessage(error)}`));
  }

  private showHeld(id: string): void {
    const meta = this.get(id);
    if (!meta) return;
    meta.queued = this.held.get(id)?.length ?? 0;
    this.pushSessions();
  }

  /**
   * Sends the first message that waited, if the conversation is really free: a runtime also goes idle
   * while it is starting for a message that is still on its way.
   */
  private releaseHeld(id: string): boolean {
    const active = this.active.get(id);
    if (this.configDispatches.get(id) || active && (active.starting || active.adapter.busy || active.turnPending || active.approvals.size || active.tearingDown)) return false;
    const [next, ...rest] = this.held.get(id) ?? [];
    if (!next) return false;
    if (rest.length) this.held.set(id, rest);
    else this.held.delete(id);
    this.showHeld(id);
    void next.send().catch((error: unknown) => {
      this.emit(id, { type: 'error', message: errorMessage(error) });
      this.releaseHeld(id);
    });
    return true;
  }

  private dropHeld(id: string): void {
    const dropped = this.held.get(id) ?? [];
    const waiting = dropped.length;
    this.held.delete(id);
    const meta = this.get(id);
    if (meta) for (const { item } of dropped) this.deps.bots?.undelivered(meta, item);
    if (meta && waiting) meta.queued = 0;
    if (waiting) this.note(id, `${waiting === 1 ? 'A waiting message was' : `${waiting} waiting messages were`} not sent, because the session stopped.`, 'warn');
  }

  private recordDirectUserActivity(meta: SessionMeta, ts: number): void {
    meta.lastUserMessageAt = ts;
    // Writing to a session is looking at it.
    delete meta.unseenAt;
    delete meta.unseenFailed;
  }

  /** Replaces a sent prompt only when its adapter can restore a durable pre-message checkpoint. */
  async editAndResend(id: string, userItemId: string, input: UserInput): Promise<TranscriptItem[]> {
    this.assertNoReview(id);
    const meta = this.get(id);
    if (meta) this.deps.bots?.typed(meta, { item: userItemId, text: input.text });
    try {
      return await this.withoutControlled(id, () => this.editUncontrolled(id, userItemId, input));
    } catch (error) {
      if (meta) this.deps.bots?.undelivered(meta, userItemId);
      throw error;
    }
  }

  private async editUncontrolled(id: string, userItemId: string, input: UserInput): Promise<TranscriptItem[]> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (!input.text.trim() && !input.images?.length && !input.files?.length) throw new Error('Message cannot be empty');
    if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') throw new Error('Wait for the current turn to finish before editing a message');

    const items = await this.deps.store.readTranscript(id);
    const index = items.findIndex((item) => item.id === userItemId && item.kind === 'user');
    if (index < 0) throw new Error('Message no longer exists in this transcript');
    const previous = items[index] as Extract<TranscriptItem, { kind: 'user' }>;
    if (previous.routine) throw new Error('Routine fires cannot be edited and resent. Start a new turn from the composer.');
    if (previous.bot) throw new Error('Only your own messages can be edited and resent.');
    if (previous.sharedSkill || isSharedSkillCommand(input.text)) {
      throw new Error('Shared skills cannot be edited and resent. Start a new turn from the composer.');
    }
    await this.acquireTurnLease(meta, input.overrideWriterLease);
    try {
      const active = await this.ensureActive(id);
      if (active.compactionInFlight || active.approvals.size || active.adapter.busy) throw new Error('Wait for the current session activity to finish before editing a message');
      if (!active.adapter.rewindToUserMessage) throw new Error('This harness does not support editing past messages yet');
      // Validate and write before rewinding: a failed upload must not discard later turns.
      const files = input.files ? await retainMessageFiles(this.deps.store.sessionDir(id), input.files) : previous.files ?? [];
      await this.preserveUserInputs(meta, items);
      if (!(await active.adapter.rewindToUserMessage(userItemId))) throw new Error('This message can no longer be rewound');
      this.deps.log('info', `[${id}] rewound to message ${userItemId} for edit-and-resend; ${items.length - index - 1} later item(s) dropped from the transcript`);
      const revised: TranscriptItem = {
        ...previous,
        text: input.text,
        images: input.images ?? previous.images,
        files: files.length ? files : undefined,
        queuedAs: 'now',
        userInput: measureUserInput(id, input.text)
      };
      // Context is now safely at the same boundary, so the persistence rewrite cannot diverge.
      active.liveItems.clear();
      active.firstUpsertSeq?.clear();
      active.dirty.clear();
      this.stream.resetCheckpoints(active);
      active.lastAssistantText = '';
      this.pendingMerges.delete(meta);
      this.mergeReads.delete(active);
      const rewrite = this.deps.store.rewriteTranscript(id, [...items.slice(0, index), revised]);
      active.transcriptPrefixBytes = this.deps.store.transcriptPrefixBytes(id);
      await rewrite;
      this.deps.analytics.recordUserInputs(meta, [revised]);
      // A re-sent prompt is a user message too, so the sidebar treats this as its latest one.
      meta.lastUserMessageAt = Date.now();
      this.schedulePersist(meta);
      this.pushSessions();
      await this.dispatchUserInput(meta, { text: promptWithFiles(revised.text, files), images: revised.images, mode: 'now', transcriptItemId: userItemId }, revised.text.startsWith('/'));
      return await this.transcript(id);
    } catch (error) {
      this.releaseLeaseIfIdle(id, 'edit_failed');
      throw error;
    }
  }

  private async dispatchInput(id: string, input: UserInput, shared?: SharedSkillAdmission, routine?: RoutineAdmission, onSend?: () => void): Promise<void> {
    this.assertNotSwitchingHarness(id);
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    return this.withConfigDispatch(id, () => this.dispatchReservedInput(id, input, shared, routine, onSend));
  }

  /** A runtime reads who its bot is once. After an edit the next turn starts a new one; a turn under way finishes first. */
  private async renewConversation(id: string): Promise<void> {
    const meta = this.get(id);
    const active = this.active.get(id);
    if (!meta || active?.botRevision === undefined || active.botRevision === this.deps.bots?.revision(meta)) return;
    if (active.starting || active.adapter.busy || active.turnPending || active.approvals.size || active.compactionInFlight) return;
    await this.stopOrdinary(id);
    this.showHeld(id);
  }

  /** Resolves once a compaction that is under way is over, well or not. */
  private async compacted({ compactionInFlight }: ActiveSession): Promise<void> {
    if (compactionInFlight) await compactionInFlight.catch(() => undefined);
  }

  private async dispatchReservedInput(id: string, input: UserInput, shared?: SharedSkillAdmission, routine?: RoutineAdmission, onSend?: () => void): Promise<void> {
    const conversation = this.active.get(id);
    if (conversation?.botRevision !== undefined) {
      // It can't be renewed while it compacts.
      await this.compacted(conversation);
      await this.renewConversation(id);
    }
    const active = await this.ensureActive(id, shared?.assertCurrent ?? routine?.check);
    routine?.check();
    // Compaction can run without marking an adapter busy. Keep a new turn from reading or
    // mutating its context until that operation has settled.
    if (active.compactionInFlight) await this.compacted(active);
    const assertCurrent = () => {
      if (this.active.get(id) !== active || active.tearingDown || active.uncertain) throw new Error('Session stopped before the message could be sent.');
    };
    assertCurrent();
    const prepared = await this.preamble.prepare(id, input);
    if (shared) {
      await shared.beforeSend();
      shared.assertCurrent();
    }
    assertCurrent();
    routine?.check();
    const queuedBehindClaudeTurn = routine && active.adapter.id === 'claude' && input.mode === 'queue' &&
      (active.adapter.busy || active.turnPending || this.get(id)?.status === 'running');
    const pending = active.turnPending = Symbol();
    if (queuedBehindClaudeTurn) active.routineQueuedBehindClaudeTurn = pending;
    if (shared) {
      // Even if a saved app preamble starts with '/', the prepared text cannot invoke a native command.
      prepared.text = `Vocs Code Shared skill turn\n\n${prepared.text}`;
      shared.record(active);
    }
    try {
      // Normal Pi steering aborts the old run; release its approval waits before handing off.
      // Queued input retains its existing approval lifecycle.
      if (active.adapter.id === 'pi' && active.adapter.busy && input.mode !== 'queue') {
        this.cancelApprovals(id, active, 'Interrupted');
      }
      // An adapter can emit its turn before acknowledging the send.
      routine?.record();
      routine?.handOff?.();
      onSend?.();
      await active.adapter.send(prepared);
      // Real adapters mark themselves busy or emit running before `send()` resolves; if an adapter
      // returned immediately while still idle with no pending approvals/work, release the turn lease.
      const currentMeta = this.get(id);
      if (
        !active.adapter.busy &&
        (!currentMeta || (currentMeta.status !== 'running' && currentMeta.status !== 'starting' && currentMeta.status !== 'awaiting'))
      ) {
        this.releaseLeaseIfIdle(id, 'send_settled', true);
      }
    } catch (e) {
      if (active.routineQueuedBehindClaudeTurn === pending) active.routineQueuedBehindClaudeTurn = undefined;
      // A refused send may go idle without a turn item. Retire only its own marker.
      if (active.turnPending === pending && !active.adapter.busy) active.turnPending = undefined;
      if (shared) {
        // Missing acknowledgement may mean it ran. Keep this runtime fenced until explicit Stop
        // instead of letting a second send overwrite the unconfirmed turn's state.
        if (active.sharedSkillTurn && this.active.get(id) === active) active.uncertain = true;
        throw new Error('Could not confirm the Shared skill send. Check the session before trying again; Vocs did not retry.');
      }
      routine?.reportFailure(e);
      throw e;
    }
    await this.preamble.consume(id, shared ? 'shared-skill' : undefined);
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
      this.mergeGateway.revoke(id);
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
      this.reportRoutineIdle(id);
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
        await this.trackControlledWrite(id, Promise.resolve(this.deps.store.upsert(meta))).catch((e) => this.deps.log('warn', `[${id}] meta persist on stop failed: ${errorMessage(e)}`));
      }
      this.pushSessions();
      if (!this.active.has(id) && !this.retiring.get(id)?.size) {
        this.scheduleTranscriptCompaction(id, 'idle');
        void this.cleanSessionTemp(id, true);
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
    const skill = this.sharedSkillAdmissions.get(id);
    if (skill) skill.canceled = true;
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
      const controlled = this.controlled.get(id);
      if (controlled) controlled.canceled = true;
      this.dropHeld(id);
      await this.stopOrdinary(id);
    });
  }

  private async stopOrdinary(id: string): Promise<void> {
    const skill = this.sharedSkillAdmissions.get(id);
    if (skill) skill.canceled = true;
    const controlled = this.controlled.get(id);
    if (controlled) {
      controlled.canceled = true;
      controlled.uncertain = true;
      this.endControlled(controlled, 'unknown');
    }
    const active = this.active.get(id);
    if (!active) return;
    this.deps.log('info', `[${id}] stopping ${active.adapter.id}${active.adapter.busy ? ' (turn in progress)' : ''}`);
    await this.disposeRuntime(id, active, 'idle');
  }

  /** App quit. Never rejects, so the caller still flushes persistence and analytics afterwards. */
  async stopAll(): Promise<void> {
    // A session that goes idle lets the next message through, which would start a new harness now. Bots keep
    // what never reached them, and hear of it when the app is back.
    this.held.clear();
    const ids = [...new Set([...this.active.keys(), ...this.controlled.keys(), ...this.sharedSkillAdmissions.keys()])];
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

  /** Recover first: the background startup scan may not have reached this transcript yet. */
  private async preserveUserInputs(meta: SessionMeta, items: TranscriptItem[]): Promise<void> {
    if (!items.some((item) => item.kind === 'user' && item.userInput?.sessionId === meta.id)) return;
    this.deps.analytics.recordUserInputs(meta, items);
    // A failed write leaves the recovery source intact so the operation can be retried.
    await this.deps.analytics.flush(true);
  }

  async clearTranscript(id: string): Promise<void> {
    return this.withoutControlled(id, () => this.clearUncontrolled(id));
  }

  private async clearUncontrolled(id: string): Promise<void> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    await this.preserveUserInputs(meta, await this.deps.store.readTranscript(id));
    const active = this.active.get(id);
    if (active) {
      active.liveItems.clear();
      active.firstUpsertSeq?.clear();
      this.mergeReads.delete(active);
      active.transcriptPrefixBytes = Promise.resolve(0);
      this.stream.resetCheckpoints(active);
    }
    this.pendingMerges.delete(meta);
    await this.deps.store.rewriteTranscript(id, []);
    this.deps.log('info', `[${id}] transcript cleared`);
  }

  async respondApproval(sessionId: string, requestId: string, response: ApprovalResponse): Promise<void> {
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
    if (runtime) this.observeControlled(sessionId, runtime, event);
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
        if (item.kind === 'turn' && active) active.turnPending = undefined;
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
            if (meta.bot) queueMicrotask(() => this.cutShort(sessionId));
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
                void flushed.then(() => this.scheduleTranscriptCompaction(sessionId, 'idle'));
              }
              if (event.status === 'stopped') {
                this.dropHeld(sessionId);
                // The harness exited on its own: pending approvals would hang forever and the
                // adapter must be disposed, mirroring the fatal-error path.
                void this.disposeRuntime(sessionId, active).catch((e) => this.deps.log('warn', `[${sessionId}] dispose after harness stop failed: ${errorMessage(e)}`));
              }
            } else if (event.status === 'idle') {
              this.scheduleTranscriptCompaction(sessionId, 'idle');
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
            if (this.releaseHeld(sessionId)) break;
            this.releaseLeaseIfIdle(sessionId, 'idle', true);
            // Several adapters emit intermediate idle while draining their follow-up queue.
            if (active?.routineQueuedBehindClaudeTurn) active.routineQueuedBehindClaudeTurn = undefined;
            else if (!meta.queued && !active?.adapter.busy && !active?.turnPending && !active?.tearingDown) this.reportRoutineIdle(sessionId);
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
          this.pushSessions();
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
          this.pushSessions();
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
            this.dropHeld(sessionId);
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
    const lease = this.controlled.get(sessionId);
    const control = lease?.dispatched ? { operationId: lease.operationId, inputId: lease.inputId, runtimeId: lease.runtimeId, ...(lease.turnId ? { turnId: lease.turnId } : {}) } : undefined;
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
    const raw = this.trackControlledWrite(sessionId, this.deps.store.appendTranscript(sessionId, item));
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
    if (handoff && !skipFollowup && turn.status === 'completed' && (meta.config.harness === 'cursor' || meta.config.harness === 'codex-exec')) {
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
   * Relocates a session to another directory (worktree switch). A running harness is stopped;
   * provider resume state is tied to the old directory, so it is dropped (the app transcript stays).
   */
  async moveTo(id: string, cwd: string): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.withoutControlled(id, () => this.moveUncontrolled(id, cwd));
  }

  /**
   * Switches a session to another harness in place, keeping its workspace, worktree, and transcript.
   * Any running harness is stopped first and prior conversation is handed over on the next message.
   */
  async switchHarness(id: string, harness: HarnessId, opts: { model?: ModelRef; acpAgent?: string } = {}): Promise<SessionMeta> {
    this.assertNotBotOwned(id);
    return this.switchOwned(id, harness, opts);
  }

  private async switchOwned(id: string, harness: HarnessId, opts: { model?: ModelRef; acpAgent?: string }): Promise<SessionMeta> {
    this.assertNotControlled(id);
    if (this.antigravityModeUpdates.has(id)) throw new Error('Wait for the Antigravity permission update to finish.');
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (meta.archived) throw new Error('Restore this session before switching harnesses.');
    assertRunnableHarness(harness);
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    const settings = this.settings();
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
        return this.setModel(id, opts.model);
      }
      return meta;
    }
    if (this.unprovenDisposals.has(id)) {
      throw new Error('Previous runtime disposal did not complete cleanly; stop the session or restart before switching harnesses.');
    }
    const active = this.active.get(id);
    const activity = this.activity(id);
    if (
      this.configDispatches.has(id) ||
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
    this.harnessSwitches.set(id, token);
    try {
      return await this.commitHarnessSwitch(meta, harness, targetAcpAgent, opts.model ?? settings.defaultModelByHarness[harness]);
    } finally {
      if (this.harnessSwitches.get(id) === token) this.harnessSwitches.delete(id);
    }
  }

  private async commitHarnessSwitch(meta: SessionMeta, harness: HarnessId, targetAcpAgent: string | undefined, nextModel: ModelRef | undefined): Promise<SessionMeta> {
    const { id } = meta;
    // Fence even a previously stopped runtime: ordinary Stop alone permits late callbacks.
    this.runtimeSeq.set(id, (this.runtimeSeq.get(id) ?? 0) + 1);
    const priorActive = this.active.get(id);
    await this.stopOrdinary(id);
    const activity = this.activity(id);
    if (activity.tearingDown || activity.uncertain || priorActive?.disposalFailed || this.unprovenDisposals.has(id)) {
      throw new Error('Previous runtime disposal did not complete cleanly; wait for it to stop before switching harnesses.');
    }

    const fromHarness = meta.config.harness;
    const fromAcpAgent = meta.config.acpAgent;
    const items = await this.deps.store.readTranscript(id);
    const hasConversation = items.some((item) => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'plan');
    // Don't overwrite the prior pending handoff: the persisted index selects the slot only on success.
    const alternate = !!meta.pendingForkContext && !meta.pendingForkContextAlternate;
    if (hasConversation) {
      await this.deps.store.writeBlob(id, alternate ? ALTERNATE_FORK_CONTEXT_FILE : FORK_CONTEXT_FILE, renderForkContext(items, fromHarness, harness, 'switch'));
    }
    // A retired session has no runtime to drain. Never transfer its background work or grants.
    const retired = fromHarness === 'native';
    if (retired) await this.deps.routines?.pauseForRetirement(id);
    const nativeGoal = (await this.goals.resolveNativeGoal({ config: { ...meta.config, harness }, bot: meta.bot })) ?? undefined;
    const systemPrompt = HARNESS_BY_ID[harness].capabilities.systemPrompt;
    const nextPermission = closestPermissionMode(harness, retired && meta.config.permissionMode !== 'plan' ? 'ask' : meta.config.permissionMode);
    const permissionClamped = nextPermission !== meta.config.permissionMode;
    const goalPaused = (retired || harness === 'antigravity') && meta.goal?.status === 'active';
    const nextUsage = { ...meta.usage };
    delete nextUsage.contextTokens;
    delete nextUsage.contextWindow;
    await this.deps.store.commitSessionPatch(meta, {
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
      ...(fromHarness === 'codex-exec' && items.some(item => /^item_\d+$/.test(item.id)) ? { legacyExecHistory: true as const } : {}),
      updatedAt: Date.now()
    });
    this.deps.analytics.touchSession(meta);
    this.pushSessions();
    const acpPresets = this.settings().acpAgents;
    const fromPreset = fromHarness === 'acp' && fromAcpAgent ? acpPresets.find((a) => a.id === fromAcpAgent) : undefined;
    const toPreset = harness === 'acp' && targetAcpAgent ? acpPresets.find((a) => a.id === targetAcpAgent) : undefined;
    const fromName = fromPreset ? `ACP (${fromPreset.name})` : HARNESS_BY_ID[fromHarness].name;
    const toName = toPreset ? `ACP (${toPreset.name})` : HARNESS_BY_ID[harness].name;
    const parts = [`Switched harness from ${fromName} to ${toName} in the same workspace.`];
    if (hasConversation) parts.push('The conversation above will be handed over as context on your next message unless you choose to continue without prior chat.');
    if (permissionClamped) parts.push(`Permission mode tightened to ${nextPermission}.`);
    if (retired) parts.push('Prior routines and active goals remain paused.');
    else if (goalPaused) parts.push('Active goal paused (Antigravity requires direct user prompts).');
    this.emit(id, { type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'info', text: parts.join(' ') } });
    this.deps.log('info', `[${id}] harness switched ${fromHarness} → ${harness}${targetAcpAgent ? `:${targetAcpAgent}` : ''} (model=${describeModel(meta.activeModel)} permissions=${meta.config.permissionMode} cwd=${meta.cwd}${hasConversation ? '; handoff queued' : ''})`);
    return meta;
  }

  /** Clears a pending cross-harness/fork conversation handoff while keeping the workspace and local transcript. */
  async discardPendingHandoff(id: string): Promise<SessionMeta> {
    this.assertNotControlled(id);
    if (this.antigravityModeUpdates.has(id)) throw new Error('Wait for the Antigravity permission update to finish.');
    if (this.fastModeUpdates.has(id)) throw new Error('Wait for the Fast mode update to finish.');
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (meta.archived) throw new Error('Restore this session before changing its handoff.');
    if (!meta.pendingForkContext) return meta;
    const active = this.active.get(id);
    const activity = this.activity(id);
    if (
      this.configDispatches.has(id) ||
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
    this.harnessSwitches.set(id, token);
    try {
      await this.deps.store.commitSessionPatch(meta, {
        pendingForkContext: undefined,
        pendingForkContextAlternate: undefined,
        updatedAt: Date.now()
      });
      await Promise.all([
        this.deps.store.deleteBlob(id, FORK_CONTEXT_FILE).catch((e) => this.deps.log('warn', `[${id}] delete handoff blob failed: ${errorMessage(e)}`)),
        this.deps.store.deleteBlob(id, ALTERNATE_FORK_CONTEXT_FILE).catch((e) => this.deps.log('warn', `[${id}] delete alternate handoff blob failed: ${errorMessage(e)}`))
      ]);
      this.pushSessions();
      this.emit(id, {
        type: 'item.upsert',
        item: {
          id: shortId('i_'),
          kind: 'info',
          ts: Date.now(),
          level: 'info',
          text: 'Continuing without sending prior chat context. Your workspace and local transcript are unchanged.'
        }
      });
      this.deps.log('info', `[${id}] pending conversation handoff discarded by user`);
      return meta;
    } finally {
      if (this.harnessSwitches.get(id) === token) this.harnessSwitches.delete(id);
    }
  }

  private async moveUncontrolled(id: string, cwd: string): Promise<SessionMeta> {
    const meta = this.get(id);
    if (!meta) throw new Error('Session not found');
    if (!path.isAbsolute(cwd)) throw new Error('Worktree path must be absolute');
    if (path.resolve(meta.cwd) === path.resolve(cwd)) return meta;
    const wasRunning = !!this.active.get(id);
    if (wasRunning) await this.stop(id);
    this.leases.release(id, 'move');
    this.deps.log('info', `[${id}] session moved ${meta.cwd} → ${cwd}${wasRunning ? ' (harness was running; provider resume state dropped)' : ''}`);
    meta.cwd = cwd;
    const info = await worktreeInfo(cwd).catch(() => null);
    const managedBase = meta.config.projectRoot
      ? path.join(path.resolve(meta.config.projectRoot), '.vocs-code', 'worktrees') + path.sep
      : null;
    const managed = !!managedBase && cwd.startsWith(managedBase);
    meta.worktreeBranch = managed ? info?.branch : undefined;
    // Keep `nativeHistory` (stored in the session dir, cwd-independent); drop provider session ids.
    const ref = { ...meta.harnessRef };
    delete ref.claudeSessionId;
    delete ref.codexThreadId;
    delete ref.piSessionFile;
    delete ref.acpSessionId;
    delete ref.forkOnResume;
    meta.harnessRef = ref;
    await this.deps.store.upsert(meta);
    this.pushSessions();
    this.emit(id, {
      type: 'item.upsert',
      item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'info', text: `Session moved to ${cwd}${wasRunning ? ' — the harness restarts on the next message.' : '.'}` }
    });
    return meta;
  }

  /**
   * A worktree branch name for what the first prompt asks for. The background model that titles
   * sessions names it when one is usable (the utility model, else the model chosen for the
   * session); otherwise, or when it fails, the prompt's own words with the filler dropped.
   */
  async suggestBranchName(prompt: string, model?: ModelRef): Promise<{ name: string; source: 'model' | 'prompt' }> {
    const text = prompt.trim().slice(0, 4000);
    if (!text) return { name: '', source: 'prompt' };
    const named = await generateBranchName(text, this.settings().providers, this.deps.getSecret, this.settings().utilityModel ?? model, this.deps.log);
    return named ? { name: named, source: 'model' } : { name: branchNameFromText(text), source: 'prompt' };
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

  async readToolOutputBlob(id: string, hash: string): Promise<{ content: string | null; bytes?: number }> {
    if (!this.get(id)) throw new Error('Session not found');
    const content = await this.deps.store.readToolOutputBlob(id, hash);
    if (content === null) return { content: null };
    return { content, bytes: Buffer.byteLength(content, 'utf8') };
  }

  private isQuiescentForCompaction(id: string, active: ActiveSession | undefined): boolean {
    if (this.controlled.has(id)) return false;
    const meta = this.get(id);
    if (!meta) return false;
    if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting' || meta.queued) return false;
    if (!active) return true;
    if (
      active.adapter.busy ||
      active.turnPending ||
      active.tearingDown ||
      active.dirty.size > 0 ||
      active.approvals.size > 0 ||
      this.mergeReads.has(active)
    ) {
      return false;
    }
    for (const item of active.liveItems.values()) {
      if ((item.kind === 'assistant' && item.streaming) || (item.kind === 'tool' && item.status === 'running') || (item.kind === 'approval' && !item.decision)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Triggers background transcript compaction only when the session is quiescent (never during an
   * active streaming turn or controlled lease). When a mounted runtime is idle, first verifies
   * compaction is actually needed before resetting its live-overlay prefix so ordinary turns never
   * disturb `transcriptPrefixBytes` or in-flight merge-card lookups.
   */
  private scheduleTranscriptCompaction(id: string, reason: 'idle' | 'archive'): void {
    if (typeof this.deps.store.compactTranscript !== 'function') return;
    if (this.compactingTranscripts.has(id)) return;
    const active = this.active.get(id);
    if (!this.isQuiescentForCompaction(id, active)) return;

    this.compactingTranscripts.add(id);
    const run = async (): Promise<void> => {
      if (active) {
        if (typeof this.deps.store.needsTranscriptCompaction !== 'function') return;
        const needed = await this.deps.store.needsTranscriptCompaction(id);
        if (!needed) return;
        // Re-verify quiescence after the async check; if anything became active, skip cleanly.
        if (this.active.get(id) !== active || !this.isQuiescentForCompaction(id, active)) return;
        active.liveItems.clear();
        active.firstUpsertSeq?.clear();
        active.itemRevisions?.clear();
        active.persistedRevisions?.clear();
        const task = this.deps.store.compactTranscript(id, { reason });
        active.transcriptPrefixBytes = this.deps.store.transcriptPrefixBytes(id);
        await task;
        return;
      }
      await this.deps.store.compactTranscript(id, { reason });
    };
    void run()
      .catch((error) => this.deps.log('debug', `[${id}] transcript compaction skipped: ${errorMessage(error)}`))
      .finally(() => {
        this.compactingTranscripts.delete(id);
      });
  }

  async exportMarkdown(id: string): Promise<string> {
    const items = await this.transcript(id);
    const hydrated = this.deps.store.hydrateTranscriptToolBlobs
      ? await this.deps.store.hydrateTranscriptToolBlobs(id, items)
      : items;
    return exportSessionMarkdown(this.get(id), hydrated);
  }

  async projectRootFor(cwd: string): Promise<string | null> {
    return gitRoot(cwd);
  }
}
