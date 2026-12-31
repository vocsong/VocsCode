/**
 * Session creation, chat import, metadata patching, pin/view state, archiving, housekeeping,
 * deletion, directory relocation, and worktree/temp cleanup controller for SessionManager.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AppSettings,
  BotSessionTag,
  CreateSessionRequest,
  GoalState,
  HarnessId,
  ModelRef,
  SessionConfig,
  SessionEvent,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../shared/types';
import { branchNameFromText, branchSlug, normalizeBranchPrefix } from '../shared/branch-prefix';
import { fastModeSupport } from '../shared/fast-mode';
import { assertPermissionModeOffered, assertRunnableHarness } from '../shared/harness-meta';
import { hasOngoingWork } from '../shared/ongoing';
import { parseSharedSkillCommand, sharedSkillSupported } from '../shared/shared-skills';
import { WorktreeLeaseConflictError, type WorktreeLeaseMode } from '../shared/worktree-leases';
import type { ParsedChatImport } from './chat-import';
import { representsChatImport } from './chat-import-identity';
import { renderForkContext } from './fork-context';
import {
  createWorktree,
  gitDeleteBranch,
  gitRoot,
  gitWorktrees,
  removeWorktree,
  restoreWorktree,
  slugify,
  worktreeAddForBranch,
  worktreeInfo
} from './git';
import { emptyUsage } from './models/static-models';
import { cleanSessionTempDir } from './session-env';
import { seedSessionPreamble } from './session-preamble';
import { generateBranchName, titleFromPrompt } from './session-title';
import {
  describeModel,
  measureUserInput,
  type ActiveSession,
  type SessionActivity,
  type SessionManagerDeps,
  type SessionSendSource,
  type SharedSkillResolver
} from './session-types';
import { errorMessage, shortId } from './util/async';
import { canonicalCwdKey, type WorktreeLeaseManager } from './worktree-leases';
import { forceDropWorktree } from './worktree-lifecycle';

/** How stale a session's `lastViewedAt` may get before viewing it again rewrites the stamp. */
const VIEW_STAMP_REFRESH_MS = 5 * 60_000;

export interface SessionLifecycleHost {
  store: SessionManagerDeps['store'];
  settingsStore: SessionManagerDeps['settings'];
  analytics: SessionManagerDeps['analytics'];
  routines: SessionManagerDeps['routines'];
  diagnostics: SessionManagerDeps['diagnostics'];
  recordRestorePoint: SessionManagerDeps['recordRestorePoint'];
  getSecret: SessionManagerDeps['getSecret'];
  hasKnowledgeDigest(): boolean;
  leases: WorktreeLeaseManager;
  getSession(id: string): SessionMeta | undefined;
  getActive(id: string): ActiveSession | undefined;
  hasActiveOrRetiring(id: string): boolean;
  activity(id: string): SessionActivity;
  settings(): AppSettings;
  leaseOwnerGroup(bot: SessionMeta['bot'] | undefined): string | undefined;
  assertNotBotOwned(id: string): void;
  withoutControlled<T>(id: string, operation: () => Promise<T>): Promise<T>;
  hasConfigDispatch(id: string): boolean;
  hasSharedSkillAdmission(id: string): boolean;
  hasPersistTimer(id: string): boolean;
  isFastModeUpdating(id: string): boolean;
  isAntigravityModeUpdating(id: string): boolean;
  isSwitchingHarness(id: string): boolean;
  primeKnowledge(meta: SessionMeta): Promise<void>;
  harnessGoal(harness: HarnessId): Promise<string | null>;
  kickoffGoalPrompt(goal: GoalState): string;
  initPendingMerges(meta: SessionMeta): void;
  preserveUserInputs(meta: SessionMeta, items: TranscriptItem[]): Promise<void>;
  scheduleTranscriptCompaction(id: string, reason: 'idle' | 'archive'): void;
  cancelPersist(id: string): void;
  cancelGitState(id: string): void;
  clearTitleState(id: string): void;
  clearUnprovenDisposal(id: string): void;
  stop(id: string): Promise<void>;
  dispatchSharedSkill(id: string, text: string, resolve: SharedSkillResolver, expected?: string, onRecorded?: () => void): Promise<void>;
  send(id: string, input: UserInput): Promise<void>;
  sendAs(id: string, input: UserInput, source: SessionSendSource, originalText?: string): Promise<void>;
  scheduleLlmTitle(id: string, source: { prompt: string }): void;
  recordDirectUserActivity(meta: SessionMeta, ts: number): void;
  note(id: string, text: string, level?: 'info' | 'warn' | 'error'): void;
  pushSessions(): void;
  emit(sessionId: string, event: SessionEvent): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

export class SessionLifecycleController {
  /** Serialize imports so concurrent requests cannot publish the same source conversation twice. */
  private importQueue: Promise<void> = Promise.resolve();
  /** Blocks turn admission and ordinary edits during the checked housekeeping commit. */
  private readonly housekeepArchives = new Set<string>();

  constructor(private readonly host: SessionLifecycleHost) {}

  isHousekeeping(id: string): boolean {
    return this.housekeepArchives.has(id);
  }

  assertNotHousekeeping(id: string): void {
    if (this.housekeepArchives.has(id)) throw new Error('This session is being archived by Housekeep.');
  }

  async cleanSessionTemp(id: string, onlyIfInactive = false): Promise<void> {
    try {
      const removed = await cleanSessionTempDir(
        this.host.store.sessionDir(id),
        onlyIfInactive ? () => !this.host.hasActiveOrRetiring(id) : undefined
      );
      if (removed) {
        this.host.diagnostics?.emit({
          level: 'info',
          subsystem: 'worktree',
          event: 'worktree.temp_cleaned',
          sessionId: id,
          ok: true
        });
      }
    } catch (error) {
      this.host.log('warn', `[${id}] could not clean session temp dir: ${errorMessage(error)}`);
      this.host.diagnostics?.emit({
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
      this.host.log('warn', `[${sessionId}] failed-create worktree rollback incomplete (${created.path}, ${created.branch}): ${failures.join('; ')}`);
    } else {
      this.host.log('info', `[${sessionId}] rolled back newly created worktree ${created.path}${created.createdBranch ? ` and branch ${created.branch}` : ''}`);
    }
    this.host.diagnostics?.emit({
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

  async importChats(chats: ParsedChatImport[], options: { repairOnly?: boolean } = {}): Promise<{ imported: SessionMeta[]; skipped: number }> {
    const run = this.importQueue.then(async () => {
      const imported: SessionMeta[] = [];
      const roots = new Set<string>();
      let skipped = 0;
      const registerRoots = async (): Promise<void> => {
        if (!roots.size) return;
        const settings = this.host.settings();
        const folders = [...new Set([...settings.folders, ...roots])];
        const recentProjects = [...new Set([...roots, ...settings.recentProjects])].slice(0, 12);
        if (!isDeepStrictEqual(folders, settings.folders) || !isDeepStrictEqual(recentProjects, settings.recentProjects)) {
          await this.host.settingsStore.update({ folders, recentProjects });
        }
      };
      try {
        try {
          for (const { candidate, items } of chats) {
            const existing = this.host.store.list().find((session) => representsChatImport(session, candidate));
            if (existing) {
              // A previous batch may have saved the session but failed to register its project.
              if (existing.config?.projectRoot) roots.add(existing.config.projectRoot);
              skipped++;
              continue;
            }
            // Repair must never recreate a chat deleted since its preview was shown.
            if (options.repairOnly) throw new Error('This conversation is no longer in Vocs Code. Scan again before repairing registration.');
            const id = `import_${createHash('sha256').update(`${candidate.source}\0${candidate.sourceSessionId}`).digest('hex').slice(0, 32)}`;
            const collision = this.host.store.get(id);
            if (collision) throw new Error('Imported session identifier is already in use');
            const harness = candidate.source;
            const model = this.host.settings().defaultModelByHarness[harness];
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
            await this.host.store.importSession(meta, items, renderForkContext(items, harness, harness));
            imported.push(meta);
            roots.add(meta.config.projectRoot);
          }
        } catch (error) {
          try {
            await registerRoots();
          } catch (registrationError) {
            // Preserve the original import error; a retry still repairs registration for committed rows.
            this.host.log('warn', `Imported project registration failed: ${errorMessage(registrationError)}`);
          }
          throw error;
        }
        await registerRoots();
        return { imported, skipped };
      } finally {
        if (imported.length) this.host.pushSessions();
      }
    });
    this.importQueue = run.then(
      () => undefined,
      () => undefined
    );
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

  async createWithId(
    req: CreateSessionRequest,
    id: string,
    controlCreation?: SessionMeta['controlCreation'],
    confineTo?: string,
    shared?: { text: string; resolve: SharedSkillResolver; revision: string },
    bot?: BotSessionTag,
    reviewCopy?: string
  ): Promise<SessionMeta> {
    if (req.config.fastMode !== undefined && typeof req.config.fastMode !== 'boolean') throw new Error('Fast mode must be a boolean');
    const settings = this.host.settings();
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
        const conflict = await this.host.leases.checkConflict(existing.path, id, mode, this.host.leaseOwnerGroup(bot));
        if (conflict) {
          const canonical = await canonicalCwdKey(existing.path);
          if (!req.overrideWriterLease) {
            this.host.leases.recordPreflight('conflict', id, conflict, canonical);
            throw new WorktreeLeaseConflictError(conflict);
          }
          this.host.leases.recordPreflight('override', id, conflict, canonical);
        }
        const existingKey = await canonicalCwdKey(existing.path);
        for (const other of this.host.store.list()) {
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
        this.host.log('warn', `[${id}] worktree isolation skipped: ${cfg.projectRoot} is not a git repository`);
      }
    }
    const s = this.host.settings();
    const objective = req.goal?.trim() ?? '';
    const chosenTitle = req.title?.trim();
    let meta: SessionMeta;
    try {
      // A session created with a goal on a harness that owns `/goal` belongs to the harness: the
      // objective is sent to it as a command and the app sets no goal state (see shared/goal-driver.ts).
      const nativeGoal = objective ? await this.host.harnessGoal(cfg.harness) : null;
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
      if (this.host.hasKnowledgeDigest() && bot?.role !== 'chat' && bot?.role !== 'review' && this.host.settings().knowledge?.prime !== false) {
        await this.host.primeKnowledge(meta);
      }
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
      this.host.initPendingMerges(meta);
      await this.host.store.upsert(meta);
    } catch (error) {
      if (createdWorktree) await this.rollbackCreatedWorktree(id, createdWorktree);
      throw error;
    }
    this.host.log('info', `[${id}] session created: harness=${cfg.harness} model=${describeModel(meta.activeModel)} permissions=${cfg.permissionMode} cwd=${cwd}${worktreeBranch ? ` worktree=${worktreeBranch}` : ''}${meta.goal ? ' goal=yes' : ''}${meta.nativeGoal ? ` native-goal=${meta.nativeGoal}` : ''}`);
    if (sharedWithSession) {
      this.host.diagnostics?.emit({
        level: 'info',
        subsystem: 'worktree',
        event: 'worktree.shared_checkout',
        sessionId: id,
        ok: true,
        meta: { cwd, branch: worktreeBranch ?? null, otherSessionId: sharedWithSession.id }
      });
      if (!bot) {
        this.host.note(id, `Sharing worktree ${cwd} with "${sharedWithSession.title}". Concurrent writes require confirmation.`, 'info');
      }
    }
    this.host.analytics.touchSession(meta);
    if (!bot) {
      const recent = [cfg.projectRoot, ...s.recentProjects.filter((p) => p !== cfg.projectRoot)].slice(0, 12);
      // The folder keeps its sidebar entry even after its last session is archived or deleted.
      const folders = s.folders.includes(cfg.projectRoot) ? s.folders : [...s.folders, cfg.projectRoot];
      await this.host.settingsStore.update({ recentProjects: recent, folders });
    }
    if (shared) {
      // Like a regular first prompt, Start returns the created session while its first turn starts.
      // Reserve through the same admission path before exposing the session to the renderer.
      let recorded = false;
      void this.host
        .dispatchSharedSkill(id, shared.text, shared.resolve, shared.revision, () => {
          recorded = true;
        })
        .catch((e) => {
          // Keep the typed request available to copy back into Composer. This is neither a
          // Shared skill receipt nor a second send, including after ambiguous transport errors.
          if (!recorded && this.host.getSession(id) === meta) {
            const ts = Date.now();
            this.host.emit(id, {
              type: 'item.upsert',
              item: {
                id: shortId('u_'),
                kind: 'user',
                ts,
                text: shared.text,
                userInput: measureUserInput(id, shared.text)
              }
            });
            this.host.recordDirectUserActivity(meta, ts);
          }
          this.host.emit(id, { type: 'error', message: errorMessage(e) });
        });
      this.host.pushSessions();
      return meta;
    }
    this.host.pushSessions();
    const promptText = req.initialPrompt?.trim() ?? '';
    const initialImages = req.initialImages?.length ? req.initialImages : undefined;
    const initialFiles = req.initialFiles?.length ? req.initialFiles : undefined;
    const override = req.overrideWriterLease ? { overrideWriterLease: true } : {};
    if (meta.nativeGoal) {
      // A slash command has to open its message, so the objective rides along as its argument. The
      // harness's own goal takes it from there — no kickoff prompt, no app-side continuation.
      if (!chosenTitle) this.host.scheduleLlmTitle(id, { prompt: promptText || objective });
      void this.host.sendAs(id, { text: `/${meta.nativeGoal} ${objective}`, ...override }, 'user', '').catch((e) => this.host.emit(id, { type: 'error', message: errorMessage(e) }));
      if (promptText || initialImages || initialFiles) {
        void this.host.send(id, { text: promptText, images: initialImages, files: initialFiles, ...override }).catch((e) => this.host.emit(id, { type: 'error', message: errorMessage(e) }));
      }
    } else if (promptText || initialImages || initialFiles) {
      // A user-supplied title stands; otherwise the prompt-derived one is only a placeholder
      // until the LLM title call lands.
      if (!chosenTitle && promptText) this.host.scheduleLlmTitle(id, { prompt: promptText });
      const prompt = meta.goal && promptText ? `${promptText}\n\nActive goal: ${meta.goal.objective}` : promptText;
      void this.host.sendAs(id, { text: prompt, images: initialImages, files: initialFiles, ...override }, 'user', promptText).catch((e) => this.host.emit(id, { type: 'error', message: errorMessage(e) }));
    } else if (meta.goal) {
      void this.host.sendAs(id, { text: this.host.kickoffGoalPrompt(meta.goal), ...override }, 'goal').catch((e) => this.host.emit(id, { type: 'error', message: errorMessage(e) }));
    }
    return meta;
  }

  async delete(id: string, removeWt = false): Promise<void> {
    this.host.assertNotBotOwned(id);
    if (await this.deleteOne(id, removeWt)) this.host.pushSessions();
  }

  /**
   * Deletes several sessions as one operation — removing a project folder from the app takes its
   * whole session list with it. The list is pushed once, at the end, so the renderer sees a single
   * departure and picks one replacement selection instead of hopping through the doomed rows.
   */
  async deleteMany(ids: string[]): Promise<number> {
    let removed = 0;
    for (const id of ids) {
      if (this.host.getSession(id)?.bot) continue;
      const removeWt = !!this.host.getSession(id)?.worktreeBranch;
      if (await this.deleteOne(id, removeWt)) removed++;
    }
    if (removed) this.host.pushSessions();
    return removed;
  }

  /** The delete itself, without the list push; resolves false when the id is already gone. */
  private async deleteOne(id: string, removeWt: boolean): Promise<boolean> {
    return this.host.withoutControlled(id, () => this.deleteUncontrolled(id, removeWt));
  }

  async deleteUncontrolled(id: string, removeWt: boolean): Promise<boolean> {
    const meta = this.host.getSession(id);
    if (!meta) return false;
    const t0 = Date.now();
    await this.host.stop(id);
    this.host.leases.release(id, 'delete');
    await this.cleanSessionTemp(id);
    await this.host.preserveUserInputs(meta, await this.host.store.readTranscript(id));
    this.host.cancelPersist(id);
    this.host.cancelGitState(id);
    this.host.clearTitleState(id);
    this.host.clearUnprovenDisposal(id);
    const tStop = Date.now();
    if (meta.worktreeBranch && removeWt) {
      try {
        await forceDropWorktree({
          projectRoot: meta.config.projectRoot,
          wtPath: meta.cwd,
          branch: meta.worktreeBranch,
          label: meta.title,
          sessionId: id,
          recordRestorePoint: this.host.recordRestorePoint,
          diagnostics: this.host.diagnostics,
          log: this.host.log
        });
      } catch (e) {
        this.host.log('warn', `[${id}] worktree removal failed: ${errorMessage(e)}`);
      }
    }
    const tWorktree = Date.now();
    await this.host.store.remove(id);
    await this.cleanupRoutines(id);
    const tStore = Date.now();
    this.host.log('info', `[${id}] session deleted (${meta.config.harness}, "${meta.title.slice(0, 60)}")${meta.worktreeBranch ? `; worktree ${meta.worktreeBranch} ${removeWt ? 'removed' : 'kept'}` : ''}`);
    if (tStore - t0 >= 1000) this.host.log('warn', `slow session delete ${id}: stop ${tStop - t0}ms, worktree ${tWorktree - tStop}ms, store ${tStore - tWorktree}ms`);
    return true;
  }

  async patch(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    return this.host.withoutControlled(id, () => this.patchUncontrolled(id, patch));
  }

  async patchUncontrolled(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    if ('controlCreation' in patch || 'bot' in patch) throw new Error('Session ownership is host-owned');
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (patch.config && patch.config.harness !== meta.config.harness) throw new Error('Use Switch harness to change a session’s harness.');
    if (patch.config && patch.config.piRuntime !== meta.config.piRuntime) throw new Error('Pi runtime cannot be changed after session creation');
    // A rename is the user naming the session: no title model may overwrite it afterwards.
    const named = patch.title !== undefined ? { titleIsPlaceholder: undefined, titleIsAutomatic: false } : {};
    Object.assign(meta, patch, named, { updatedAt: Date.now() });
    await this.host.store.upsert(meta);
    this.host.pushSessions();
    return meta;
  }

  /**
   * Pins a session to the top of its folder; the first pin sits on top, later pins below it.
   * Pin state must not bump updatedAt: the unpinned section orders by it, and pinning or
   * reordering pins must not reshuffle the rest of the list.
   */
  async setPinned(id: string, pinned: boolean): Promise<SessionMeta> {
    this.assertNotHousekeeping(id);
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (pinned) {
      meta.pinned = true;
      meta.pinnedAt = Date.now();
    } else {
      meta.pinned = undefined;
      delete meta.pinnedAt;
    }
    await this.host.store.upsert(meta);
    this.host.pushSessions();
    return meta;
  }

  /**
   * The session counted as viewed: clears "done · not viewed" and stamps the view for the activity
   * tray's Recent list. Like pinning, it must not bump updatedAt — viewing must not reorder rows.
   */
  async markViewed(id: string): Promise<SessionMeta> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    // Every return to the window re-views what is on screen. With no mark to clear and a fresh
    // stamp, Recent's order would not change: skip rewriting the index and broadcasting the list.
    if (meta.unseenAt === undefined && meta.lastViewedAt !== undefined && Date.now() - meta.lastViewedAt < VIEW_STAMP_REFRESH_MS) return meta;
    const before = { unseenAt: meta.unseenAt, unseenFailed: meta.unseenFailed, lastViewedAt: meta.lastViewedAt };
    delete meta.unseenAt;
    delete meta.unseenFailed;
    meta.lastViewedAt = Date.now();
    try {
      await this.host.store.upsert(meta);
    } catch (e) {
      // Disk still has the mark; keep memory agreeing with it so the next view retries.
      Object.assign(meta, before);
      throw e;
    }
    this.host.pushSessions();
    return meta;
  }

  /** Persists a pinned-section drag reorder: ids in display order get ascending pin stamps. */
  async setPinOrder(ids: string[]): Promise<void> {
    let changed = false;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) continue;
      const meta = this.host.getSession(id);
      if (!meta || !meta.pinned) continue;
      // Small ordinals keep future pins (stamped with Date.now()) below the reordered section.
      const pinnedAt = i + 1;
      if (meta.pinnedAt === pinnedAt) continue;
      meta.pinnedAt = pinnedAt;
      await this.host.store.upsert(meta);
      changed = true;
    }
    if (changed) this.host.pushSessions();
  }

  /** Housekeeping must not stop a harness or acknowledge an unproven workspace writer. */
  canHousekeep(id: string): boolean {
    return !this.housekeepArchives.has(id) && this.housekeepIdle(id);
  }

  private housekeepIdle(id: string): boolean {
    const meta = this.host.getSession(id);
    if (
      !meta ||
      meta.bot ||
      meta.archived ||
      meta.pinned ||
      hasOngoingWork(meta) ||
      this.host.hasConfigDispatch(id) ||
      this.host.hasSharedSkillAdmission(id) ||
      this.host.hasPersistTimer(id) ||
      this.host.isFastModeUpdating(id) ||
      this.host.isAntigravityModeUpdating(id) ||
      this.host.isSwitchingHarness(id)
    ) {
      return false;
    }
    const activity = this.host.activity(id);
    return !activity.active && activity.quiescent;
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
      const meta = this.host.getSession(id);
      if (!meta) throw new Error('Session is no longer idle or eligible.');
      const before = { archived: meta.archived, updatedAt: meta.updatedAt };
      // Keep the same object: other session bookkeeping can have a reference to the live row.
      Object.assign(meta, { archived: true, updatedAt: Date.now() });
      try {
        await this.host.store.upsert(meta);
      } catch (error) {
        // upsert sets the in-memory row before writing the index. Restore the visible state on failure.
        Object.assign(meta, before);
        throw new Error(
          removed ? 'Worktree removed; the session archive could not be saved. Its branch is retained.' : 'The session archive could not be saved.',
          { cause: error }
        );
      }
      await this.cleanupRoutines(id);
      this.host.leases.release(id, 'housekeep');
      void this.cleanSessionTemp(id);
      this.host.log('info', `[${id}] session archived by Housekeep${removed ? ' (worktree removed)' : ''}`);
      this.host.pushSessions();
      this.host.scheduleTranscriptCompaction(id, 'archive');
      void this.host.store.pruneArchivedPiLogs?.(id, meta.harnessRef.piSessionFile).catch((e) =>
        this.host.log('debug', `[${id}] archived pi log cleanup skipped: ${errorMessage(e)}`)
      );
      return removed;
    } finally {
      this.housekeepArchives.delete(id);
    }
  }

  /** Archives a session; with `removeWt` it also deletes the worktree (the branch is kept so unarchive can restore it). */
  async setArchived(id: string, archived: boolean, removeWt = false, forceWt = false): Promise<SessionMeta> {
    this.host.assertNotBotOwned(id);
    return this.host.withoutControlled(id, () => this.archiveUncontrolled(id, archived, removeWt, forceWt));
  }

  async archiveUncontrolled(id: string, archived: boolean, removeWt: boolean, forceWt: boolean): Promise<SessionMeta> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (archived) {
      // An archived session leaves the sidebar, so nothing of it may keep running: stop the harness
      // (and everything it spawned) whether or not the worktree is being removed. Unarchiving starts
      // it again on the next send.
      await this.host.stop(id);
      this.host.leases.release(id, 'archive');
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
            recordRestorePoint: this.host.recordRestorePoint,
            diagnostics: this.host.diagnostics,
            log: this.host.log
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
        this.host.log('warn', `[${id}] worktree restore failed: ${errorMessage(e)}`);
      }
    }
    this.host.log('info', `[${id}] session ${archived ? 'archived' : 'unarchived'}${archived && removeWt && meta.worktreeBranch ? ` (worktree removed${forceWt ? ', forced' : ''})` : ''}`);
    // Retry while still archived so a stale routine cannot fire during a successful cleanup.
    if (!archived && meta.archived) await this.cleanupRoutines(id);
    const updated = await this.patch(id, { archived });
    if (archived) {
      await this.cleanupRoutines(id);
      this.host.scheduleTranscriptCompaction(id, 'archive');
      void this.host.store.pruneArchivedPiLogs?.(id, updated.harnessRef.piSessionFile).catch((e) =>
        this.host.log('debug', `[${id}] archived pi log cleanup skipped: ${errorMessage(e)}`)
      );
    }
    return updated;
  }

  private async cleanupRoutines(id: string): Promise<void> {
    try {
      await this.host.routines?.removeForSession(id);
    } catch (error) {
      // Deleted and archived sessions remain ineligible even if routine storage is unavailable.
      this.host.log('warn', `[${id}] could not remove routines: ${errorMessage(error)}`);
    }
  }

  /**
   * Relocates a session to another directory (worktree switch). A running harness is stopped;
   * provider resume state is tied to the old directory, so it is dropped (the app transcript stays).
   */
  async moveTo(id: string, cwd: string): Promise<SessionMeta> {
    this.host.assertNotBotOwned(id);
    return this.host.withoutControlled(id, () => this.moveUncontrolled(id, cwd));
  }

  private async moveUncontrolled(id: string, cwd: string): Promise<SessionMeta> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (!path.isAbsolute(cwd)) throw new Error('Worktree path must be absolute');
    if (path.resolve(meta.cwd) === path.resolve(cwd)) return meta;
    const wasRunning = !!this.host.getActive(id);
    if (wasRunning) await this.host.stop(id);
    this.host.leases.release(id, 'move');
    this.host.log('info', `[${id}] session moved ${meta.cwd} → ${cwd}${wasRunning ? ' (harness was running; provider resume state dropped)' : ''}`);
    meta.cwd = cwd;
    const info = await worktreeInfo(cwd).catch((error) => {
      this.host.log('debug', `[${id}] worktreeInfo lookup skipped for moved cwd: ${errorMessage(error)}`);
      return null;
    });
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
    await this.host.store.upsert(meta);
    this.host.pushSessions();
    this.host.emit(id, {
      type: 'item.upsert',
      item: {
        id: shortId('i_'),
        kind: 'info',
        ts: Date.now(),
        level: 'info',
        text: `Session moved to ${cwd}${wasRunning ? ' — the harness restarts on the next message.' : '.'}`
      }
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
    const named = await generateBranchName(text, this.host.settings().providers, this.host.getSecret, this.host.settings().utilityModel ?? model, this.host.log);
    return named ? { name: named, source: 'model' } : { name: branchNameFromText(text), source: 'prompt' };
  }
}
