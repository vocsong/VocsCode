/**
 * Startup phase 3: sessions, routines, bots, the close question, the Processes panel and terminals.
 * They call each other both ways, so they are built together and every forward reference stays in here.
 */
import os from 'node:os';
import path from 'node:path';
import { PUSH_CHANNELS } from '../../shared/ipc';
import { closeHeldUp, closeList, closeQuestion, closeWhenDone } from '../../shared/closing';
import { hasOngoingWork } from '../../shared/ongoing';
import { sessionTitleText } from '../../shared/session-title';
import { CloseGuard, closeWork, warnsBeforeClosing } from '../close-guard';
import { DesktopFocusTracker } from '../desktop-focus';
import { gitIssues, gitMergedHeads, gitPrFacts, gitPullRequests, gitRetest, gitTestedChecks } from '../git';
import { otherProfiles } from '../identity';
import { pushToRenderer } from '../ipc';
import { RoutineScheduler } from '../routines/scheduler';
import { RoutineStore } from '../routines/store';
import { KeepAwake } from '../keep-awake';
import { resolveIntelligenceSettings } from '../../shared/intelligence';
import { ModelCatalogCache } from '../model-catalog-cache';
import type { RuntimeResolver } from '../runtime';
import { providerSecrets } from '../secret-ids';
import { SessionManager } from '../session-manager';
import { WorktreeLeaseManager } from '../worktree-leases';
import { deliverSessionNotificationBanner } from '../session-notification-banner';
import { deliverSessionNotificationSound } from '../session-notification-sound';
import { createProcessSource } from '../process-snapshot';
import { ProcessTracker } from '../process-tracker';
import { createBuilderActivityReader, readBuilderStatusFiles, resolveBuilderCheckout } from '../builder-activity';
import { TerminalManager } from '../terminal';
import { BotService } from '../bots/service';
import { BotStore } from '../bots/store';
import { mergePullRequest, previewMerge } from '../git/pr-merge';
import type { VocsHubBroker } from '../vocs-hub';
import type { BootContext, ElectronModule } from './context';
import type { IntelligenceServices } from './intelligence';
import type { DerivedStores, Stores } from './storage';

type SessionsAndBotsDeps = BootContext & Stores & Pick<DerivedStores, 'projects' | 'appInstructions' | 'analytics' | 'search'> &
  Pick<IntelligenceServices, 'sharedGitnexus' | 'gitnexusIndexer' | 'knowledge' | 'intelligenceCore' | 'memoryGateway' | 'selectGraphSession'> & {
    readonly electron: Pick<ElectronModule, 'app' | 'dialog' | 'Notification' | 'powerMonitor' | 'powerSaveBlocker' | 'shell'>;
    readonly appName: string;
    readonly isDev: boolean;
    readonly e2eQuiet: boolean;
    readonly runtime: RuntimeResolver;
    readonly vocsHub: VocsHubBroker;
    readonly focusWindow: () => void;
    readonly isQuitting: () => boolean;
  };
export type SessionsAndBots = Readonly<ReturnType<typeof startSessionsAndBots>>;

export function startSessionsAndBots({
  userData, log, diagnostics, currentWindow, pushAll, settings, secrets, store, projects, appInstructions, analytics, search,
  sharedGitnexus, gitnexusIndexer, knowledge, intelligenceCore, memoryGateway, selectGraphSession,
  electron: { app, dialog, Notification, powerMonitor, powerSaveBlocker, shell }, appName, isDev, e2eQuiet, runtime, vocsHub, focusWindow, isQuitting
}: SessionsAndBotsDeps) {
  // Session-end reflection, when the user chose `auto`: archiving a session or merging its PR is the
  // signal that it is finished. Remembered per session so a restart does not reflect on old ones.
  const reflectedStates = new Map(projects.list().map((session) => [session.id, session.archived === true || session.status === 'merged']));

  // Git state can change outside the app (an agent may run `gh` itself). Remember the last state so
  // the existing PR/merge poll becomes a passive indexing hook too, without re-indexing old parked
  // sessions at every app start.
  const indexedGitStates = new Map(projects.list().map((session) => [session.id, session.status]));

  // Fan-out hooks that need to run on every sessions change (the update prompt waits for idle).
  const sessionsChangedHooks: Array<() => void> = [];
  const keepAwake = new KeepAwake(powerSaveBlocker, log);
  let sessions: SessionManager | null = null;
  let terminals: TerminalManager | null = null;
  // Assigned below; the callbacks that reach it only fire on real activity, long after boot.
  let processesRef: ProcessTracker | null = null;
  let bots: BotService | null = null;
  const processSource = createProcessSource(runtime.resource('processes', 'windows-process-snapshot.ps1'));
  const readBuilderActivity = createBuilderActivityReader({
    resolveCheckout: resolveBuilderCheckout, readStatusFiles: readBuilderStatusFiles, now: Date.now, platform: process.platform
  });
  const builderLeads = projects.builderLeads;
  const leadsUnchanged = (leads: ReturnType<typeof builderLeads>) => {
    const current = new Map(builderLeads().map(({ id, cwd }) => [id, cwd]));
    return current.size === leads.length && leads.every(({ id, cwd }) => current.get(id) === cwd);
  };
  // Routines live in main and use only the owning session's normal send path.
  const routines = new RoutineScheduler(new RoutineStore(userData, log), {
    state: (id) => {
      const state = sessions?.routineState(id) ?? 'missing';
      // One whose session is gone is still cleared away.
      return bots?.isAutomationStopped && state !== 'missing' ? 'blocked' : state;
    },
    deliver: async (id, routine, mode, delivery) => {
      if (!sessions) throw new Error('Sessions are unavailable.');
      if (await bots?.keepRoutine(id, routine)) return;
      await sessions.deliverRoutine(id, routine, mode, delivery);
    }
  }, log);
  const modelCatalog = new ModelCatalogCache(userData, { log });
  let turnScanRevision = 0;
  const notifySession: ConstructorParameters<typeof SessionManager>[0]['notify'] = (sessionId, title, body, soundEvent) => {
    // Suppress notification cues and banners for off-screen test windows.
    if (e2eQuiet) return;
    const win = currentWindow();
    const prefs = settings.get();
    deliverSessionNotificationSound(prefs, soundEvent, (channel, cue) => pushToRenderer(win, channel, cue));
    const session = store.get(sessionId);
    const displayTitle = session ? sessionTitleText({ title, config: session.config }) : title;
    deliverSessionNotificationBanner(prefs, { sessionId, title: displayTitle, body, event: soundEvent },
      (channel, payload) => pushToRenderer(win, channel, payload));
    if (!prefs.notifications) return;
    if (win?.isFocused()) return;
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: displayTitle,
      body: body.slice(0, 200),
      silent: true
    });
    n.on('click', () => {
      const target = currentWindow();
      target?.show();
      target?.focus();
      pushAll(PUSH_CHANNELS.focusSession, { sessionId });
    });
    n.show();
  };
  const worktreeLeases = new WorktreeLeaseManager({ diagnostics, log });
  sessions = new SessionManager({
    routines,
    store,
    settings,
    runtime,
    analytics,
    diagnostics,
    leases: worktreeLeases,
    recordRestorePoint: (point) => bots ? bots.recordRestorePoint(point) : Promise.resolve(),
    getSecret: providerSecrets((id) => secrets.get(id)),
    cachedCodexModels: async () => (await modelCatalog.peek('codex')) ?? [],
    // Read on turn end only, long after the tracker below exists.
    isViewing: (id): boolean => desktopFocus.isViewing(id),
    scanTurnBuilders: async ({ id, cwd }, signal) => {
      if (isQuitting() || signal.aborted) return undefined;
      // The last cadence sample may predate a supervisor just spawned by the finishing turn.
      const raw = await processSource.snapshot();
      if (isQuitting() || signal.aborted) return undefined;
      const leads = builderLeads();
      const items = await readBuilderActivity(leads, new Map(raw.map(({ pid, startedAt }) => [pid, startedAt])), cwd);
      if (isQuitting() || signal.aborted || !leadsUnchanged(leads)) return undefined;
      turnScanRevision++; // Do not let an older, in-flight cadence scan clear this result.
      return items.get(id) ?? [];
    },
    sharedGitnexus: () => sharedGitnexus.ensure(),
    gitnexusProxyPath: runtime.resource('mcp', 'gitnexus-scope.mjs'),
    memoryServerPath: runtime.resource('mcp', 'vocs-memory.mjs'),
    mergeServerPath: runtime.resource('mcp', 'vocs-merge.mjs'),
    // Built right after the manager it drives.
    get bots() { return bots ?? undefined; },
    memoryUserData: userData,
    memoryGateway: (sessionId) => memoryGateway.attach(sessionId),
    hubServers: () => vocsHub.servers(),
    revokeMemoryGateway: (sessionId) => memoryGateway.revoke(sessionId),
    restrictMemoryGateway: (sessionId) => memoryGateway.restrictToRead(sessionId),
    appInstructions: (harness) => appInstructions.sessionPrompt(harness),
    knowledgeDigest: (scope) => knowledge.digest(scope, { seedIfEmpty: true }),
    pushEvent: (env) => {
      pushAll(PUSH_CHANNELS.sessionEvent, env);
      if (env.event.type === 'status') {
        if (env.event.status === 'idle' || env.event.status === 'stopped') processesRef?.soon(300);
        else if (env.event.status === 'starting' || env.event.status === 'running') processesRef?.wake();
      }
    },
    pushSessions: (list) => {
      keepAwake.sync(list);
      void search.syncMeta(list);
      const reflectionMode = resolveIntelligenceSettings(settings.get().intelligence).reflection;
      const liveIds = new Set<string>();
      for (const session of list) {
        // A bot's conversation has no project to index or reflect on.
        if (session.bot?.role === 'chat') continue;
        const sid = session.id;
        liveIds.add(sid);
        const previous = indexedGitStates.get(sid);
        if (previous !== session.status) {
          indexedGitStates.set(sid, session.status);
          if (session.status === 'pr' || session.status === 'merged') {
            gitnexusIndexer.schedule({
              cwd: session.cwd,
              projectRoot: session.config.projectRoot,
              reason: session.status === 'pr' ? 'pull-request' : 'merge'
            });
          }
        }
        const finished = session.archived === true || session.status === 'merged';
        const before = reflectedStates.get(sid);
        if (before !== finished) {
          reflectedStates.set(sid, finished);
          if (finished && before === false && reflectionMode === 'auto') {
            void intelligenceCore
              .reflect({ sessionId: sid, projectRoot: session.config.projectRoot, cwd: session.cwd, ...(session.worktreeBranch ? { branch: session.worktreeBranch } : {}) }, { title: session.title }, 'auto')
              .catch((e) => log('debug', `intelligence: automatic reflection skipped: ${e instanceof Error ? e.message : String(e)}`));
          }
        }
      }
      if (indexedGitStates.size > liveIds.size) {
        for (const id of indexedGitStates.keys()) if (!liveIds.has(id)) indexedGitStates.delete(id);
      }
      if (reflectedStates.size > liveIds.size) {
        for (const id of reflectedStates.keys()) if (!liveIds.has(id)) reflectedStates.delete(id);
      }
      for (const hook of sessionsChangedHooks) hook();
      pushAll(PUSH_CHANNELS.sessionsChanged, list);
    },
    notify: notifySession,
    log
  });

  const sessionsRef = sessions;

  const botStore = new BotStore(userData, log);
  const botService = bots = new BotService({
    userData,
    store: botStore,
    ...(!app.isPackaged && process.env.VOCS_CODE_BOT_COMPUTE === '1' ? {
      openCompute: async (owner: BotService) => {
        const { openDesktopCompute } = await import('../bot-compute-desktop');
        const { hostAvailability } = await import('../bot-compute-runtime');
        return openDesktopCompute({ userData, sessions: sessionsRef, bots: owner, settings: () => settings.get(),
          bot: id => botStore.current.bots.find(b => b.id === id),
          availability: hostAvailability(runtime, () => settings.get(), providerSecrets(id => secrets.get(id))),
          failed: () => log('warn', 'Paired compute unavailable; check the linked machine and checkout.'),
          async choose(roots) {
            const result = await dialog.showOpenDialog({ title: 'Link an existing bot checkout to this controller', defaultPath: roots[0], properties: ['openDirectory'] });
            return result.canceled ? undefined : result.filePaths[0];
          },
        });
      },
    } : {}),
    sessions: sessionsRef,
    settings: () => settings.get(),
    routines,
    github: {
      facts: gitPrFacts, mergedHeads: gitMergedHeads, preview: previewMerge, merge: (request, wanted) => mergePullRequest(request, true, wanted), tested: gitTestedChecks, retest: gitRetest,
      pullRequests: gitPullRequests, issues: gitIssues
    },
    serverPath: runtime.resource('mcp', 'vocs-bots.mjs'),
    trash: (dir) => shell.trashItem(dir),
    endStarted: async (sessionIds, stop, mayEnd) => {
      if (processesRef) return processesRef.endStarted(sessionIds, stop, mayEnd);
      for (const id of sessionIds) await stop(id);
      await mayEnd?.();
      return false;
    },
    // Without the tracker nobody can tell.
    lastSign: (sessionId) => processesRef?.lastSign(sessionId),
    leftRunning: (sessionId, since) => processesRef?.leftRunning(sessionId, since) ?? [],
    openTabs: (sessionId) => processesRef?.openTabs(sessionId) ?? [],
    otherProfiles: otherProfiles(app.getPath('appData'), userData),
    leasedFolders: () => worktreeLeases.leasedFolders(),
    runsFrom: { folder: app.getAppPath(), devServer: isDev },
    notify: notifySession,
    changed: () => pushAll(PUSH_CHANNELS.botsChanged, botService.snapshot()),
    log
  });
  sessionsRef.subscribe((env) => botService.onEvent(env));

  // Closing the last window ends every session, so it asks first while something is at work.
  const guard = new CloseGuard({
    work: () => {
      const { bots, jobs } = botService.snapshot();
      return closeWork({ sessions: sessionsRef.list({ refreshGit: false }), bots, jobs, isJobWorking: (id) => botService.isJobWorking(id), settled: (meta) => botService.settled(meta) });
    },
    show: (state) => {
      const window = currentWindow();
      if (!window || window.isDestroyed()) return false;
      pushToRenderer(window, PUSH_CHANNELS.closing, state);
      return true;
    },
    alert: (asked) => {
      if (e2eQuiet) return;
      if (asked) focusWindow();
      else currentWindow()?.flashFrame(true);
    },
    askNatively: async ({ work }) => {
      const window = currentWindow();
      const options: Electron.MessageBoxOptions = {
        type: 'question', title: appName, message: 'Close Vocs Code?', detail: [closeQuestion(work), '', ...closeList(work), '', ...closeHeldUp(work), '', 'If you let it wait and change your mind, close the window again.'].join('\n').trim(),
        buttons: ['Keep it open', closeWhenDone(work), 'Close anyway'], defaultId: 0, cancelId: 0, noLink: true
      };
      const { response } = await (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
      return (['keep', 'wait', 'close'] as const)[response] ?? 'keep';
    },
    quit: () => app.quit(),
    log
  });
  const holdClose = (): boolean => !isQuitting() && warnsBeforeClosing(process.env) && guard.hold();
  // macOS asks its programs to quit when it shuts down, and would take a question for a no.
  powerMonitor.on('shutdown', () => guard.letPass(60_000));
  sessionsChangedHooks.push(() => botService.onSessionsChanged());

  // Which session the desktop window is on (unseen-turn marks, the graph's selected session). The
  // window's focus/blur is wired in `MainWindowController`; the list reconcile forgets a target that
  // was deleted or archived since it was reported.
  const desktopFocus = new DesktopFocusTracker({
    hasSession: (id) => !!store.get(id),
    push: (focus) => {
      selectGraphSession(focus.sessionId);
      pushAll(PUSH_CHANNELS.desktopFocus, focus);
    }
  });
  sessionsChangedHooks.push(() => {
    desktopFocus.reconcile();
    selectGraphSession(desktopFocus.state().sessionId);
  });

  let scanningBuilders = false;

  // The Processes panel: every process the app starts, through any session, terminal or tool. It
  // observes spawns from here on, before a session, server or shell can start one, and saves what
  // it tracks so the next launch can find anything this run leaves behind.
  const processes = new ProcessTracker({
    source: processSource,
    rootPid: process.pid,
    internalPids: () => app.getAppMetrics().map((metric) => metric.pid),
    terminalRoots: () => {
      const titles = new Map((terminals?.list() ?? []).map((t) => [t.id, t.title]));
      return (terminals?.activity() ?? []).map((a) => ({ pid: a.pid, sessionId: a.sessionId, terminalId: a.terminalId, title: titles.get(a.terminalId) }));
    },
    registryFile: path.join(userData, 'processes.json'),
    cpuCount: os.availableParallelism(),
    hasWork: () => sessionsRef.list({ refreshGit: false }).some((s) => s.status === 'starting' || s.status === 'running' || s.status === 'awaiting' || hasOngoingWork(s)),
    onSummary: (summary) => pushAll(PUSH_CHANNELS.processSummary, summary),
    onSnapshot: (raw) => {
      if (isQuitting() || scanningBuilders) return;
      scanningBuilders = true;
      const leads = builderLeads();
      const revision = turnScanRevision;
      const snapshot = new Map(raw.map(({ pid, startedAt }) => [pid, startedAt]));
      void readBuilderActivity(leads, snapshot).then((items) => {
        // A move, archive or new session can change cwd fallback while Git or disk reads are pending.
        if (!isQuitting() && revision === turnScanRevision && leadsUnchanged(leads)) sessionsRef.replaceBuilderActivity(items);
      }).catch((e) => log('warn', `Builder activity sample failed: ${String(e)}`)).finally(() => {
        scanningBuilders = false;
      });
    },
    log
  });
  processesRef = processes;
  processes.start();
  terminals = new TerminalManager({
    dir: path.join(userData, 'terminals'),
    settings: () => settings.get().terminal,
    version: app.getVersion(),
    cwdOf: (id) => sessionsRef.get(id)?.cwd,
    push: (channel, payload) => {
      pushAll(channel, payload);
      // Sample soon when a terminal changes.
      if (channel === PUSH_CHANNELS.terminalsChanged) processes.soon();
    },
    log
  });
  const terminalsReady = terminals.load();
  return {
    sessions, routines, keepAwake, modelCatalog, worktreeLeases, botService, guard, holdClose, desktopFocus, processes, terminals, terminalsReady,
    /** Runs `hook` on every sessions change, after the hooks added before it and before the renderer is told. */
    onSessionsChanged: (hook: () => void) => { sessionsChangedHooks.push(hook); }
  };
}
