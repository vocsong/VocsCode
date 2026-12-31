/** Electron entry point: app lifecycle, service composition, logging, and graceful shutdown. */
import { scrubInheritedSessionId } from './session-env';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserWindow, Menu, Notification, app, ipcMain, dialog, nativeTheme, net, powerMonitor, powerSaveBlocker, shell, type IpcMainInvokeEvent } from 'electron';
import { PUSH_CHANNELS } from '../shared/ipc';
import { closeHeldUp, closeList, closeQuestion, closeWhenDone } from '../shared/closing';
import { hasOngoingWork } from '../shared/ongoing';
import { sessionTitleText } from '../shared/session-title';
import { AnalyticsStore } from './analytics';
import { reconcileForkInheritance, repriceClaudeFallbackTranscripts } from './analytics-migrations';
import { CloseGuard, closeWork, warnsBeforeClosing } from './close-guard';
import { DesktopFocusTracker, forgetVisibleOnRendererReset } from './desktop-focus';
import { incidentWriter } from './incidents';
import { DiagnosticsLogger } from './diagnostics';
import { watchEventLoop } from './diag';
import { gitIdentityFacts, gitIssues, gitMergedHeads, gitPrFacts, gitPullRequests, gitResolveCommit, gitRetest, gitTestedChecks, setGitDiagnostics, setGitLog } from './git';
import { otherProfiles, resolveAppIdentity } from './identity';
import { registerIpc, pushToRenderer } from './ipc';
import { registerRoutineHandlers } from './handlers/routines';
import { RoutineScheduler } from './routines/scheduler';
import { RoutineStore } from './routines/store';
import { withTimeout } from './util/async';
import { SkillPackService } from './skill-pack';
import { KeepAwake } from './keep-awake';
import { KnowledgeService } from './knowledge/service';
import { createKnowledgeCompleter } from './knowledge/llm';
import { createGitnexusAnchorResolver } from './knowledge/anchors';
import { IntelligenceGateway, callIntelligenceTool } from './intelligence/gateway';
import { GraphifyProvider, TESTED_GRAPHIFY_VERSION } from './intelligence/graphify';
import { GraphScheduler } from './intelligence/graph-scheduler';
import { graphHead, graphHeadStamp, snapshotCommittedCode } from './intelligence/graph-snapshot';
import { MemoryStore } from './intelligence/memory-store';
import { PassiveLearning } from './intelligence/passive-learning';
import { normalizeRoot, ProjectRegistry } from './intelligence/registry';
import { IntelligenceService } from './intelligence/service';
import { KnowledgeUsage } from './intelligence/usage';
import { resolveIntelligenceSettings } from '../shared/intelligence';
import { GITNEXUS_SERVER_ID, gitnexusSharedRoots, isGitnexusIndexed, readGitnexusRegistry, realGitnexusHome, visibleGitnexusEntries } from './mcp/gitnexus';
import { GitnexusIndexer } from './mcp/indexer';
import { createLogger, describeError, type Logger } from './log';
import { SharedGitnexusServer } from './mcp/shared-server';
import { RuntimeResolver, which } from './runtime';
import { clearReviewFolders, leftReviewFolders } from './harness/review-folder';
import { HarnessUpdateScheduler, harnessesUsingPackage, modelRefreshTargets } from './harness-update-scheduler';
import { ModelCatalogCache } from './model-catalog-cache';
import { SearchIndex } from './search';
import { SqliteWorkerHost } from './sqlite/host';
import { SecretStore } from './secrets';
import { providerSecrets } from './secret-ids';
import { createVocsAccount, VOCS_ACCOUNT_VAULT_IDS, vocsAccountRealm } from './vocs-account';
import { createVocsHub, VOCS_HUB_VAULT_IDS } from './vocs-hub';
import { connectorVaultIds, forgetInactive } from './mcp/connector-grants';
import { SessionManager } from './session-manager';
import { WorktreeLeaseManager } from './worktree-leases';
import { WorktreeLifecycleManager } from './worktree-lifecycle';
import { deliverSessionNotificationBanner } from './session-notification-banner';
import { deliverSessionNotificationSound } from './session-notification-sound';
import { retireLegacyMissionData } from './legacy-mission';
import { createProcessSource } from './process-snapshot';
import { ProcessTracker } from './process-tracker';
import { createBuilderActivityReader, readBuilderStatusFiles, resolveBuilderCheckout } from './builder-activity';
import { SettingsStore } from './settings';
import { AppInstructions } from './app-instructions';
import { runGracefulShutdown } from './shutdown';
import { SessionStore } from './store';
import { TerminalManager } from './terminal';
import { UpdateService } from './updater';
import { electronUpdaterFacade } from './updater-electron';
import { RemoteHost } from './remote/host';
import { ControlJournal } from './control/journal';
import { LocalControl } from './control/local';
import { ControlService } from './control/service';
import { windowsLocalPipe } from './control/windows-pipe';
import type { ControlResourceGuard } from './control/workspace';
import { projectSessions } from './bootstrap-sessions';
import { BotService } from './bots/service';
import { BotStore } from './bots/store';
import { mergePullRequest, previewMerge } from './git/pr-merge';
import { ANALYTICS_FIRST_SYNC_MS, AnalyticsSync } from './remote/analytics-sync';
import { PullRequestService } from './pull-requests';
import { relayUrl } from './remote/relay-url';
import { retireLegacyRemoteState } from './remote/legacy-cleanup';
import { MainWindowController, resolvePreloadPath } from './window';
import { registerAppUserModelId } from './windows-shell-identity';

scrubInheritedSessionId();

const here = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = 'Vocs Code';

// Quiet suites must not load an inherited dev server or open detached DevTools.
const e2eQuiet = process.env.VOCS_CODE_E2E_VISIBLE !== '1' && (process.env.VOCS_CODE_E2E_UI === '1' || process.env.HARNESS_E2E === '1');
const isDev = !e2eQuiet && !app.isPackaged && !!process.env.ELECTRON_RENDERER_URL;
// Before ready, including on a second launch: a hidden NSWindow alone doesn't stop app activation.
if (e2eQuiet && process.platform === 'darwin') app.setActivationPolicy('prohibited');
// Chromium stops compositing a window it believes is occluded, which is what a window parked off
// every display looks like: without this, Playwright's screenshots come back blank.
if (e2eQuiet && !app.commandLine.hasSwitch('disable-features')) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

// Electron uses its own name and AppUserModelId in development unless the host sets them explicitly.
// Keep the product name for the window and menu, but give an unpackaged run a `(Dev)` Windows
// identity and profile so it never shares the installed app's AppUserModelID, Start Menu shortcut
// or userData (see identity.ts). All of it lands before the single-instance lock, which is keyed on
// userData: an unpackaged run that took the installed profile would hold the lock, so launching the
// installed build while `npm run dev` is open would just focus the dev window and quit.
app.setName(APP_NAME);
const identity = resolveAppIdentity({
  packaged: app.isPackaged,
  appDataDir: app.getPath('appData'),
  userDataOverride: process.env.VOCS_CODE_USER_DATA
});
if (process.platform === 'win32') app.setAppUserModelId(identity.appUserModelId);
// A packaged run already lands on identity.userDataDir by default, so leave the path alone and keep
// honoring Chromium's `--user-data-dir`; unpackaged runs and an explicit override must be forced
// before the lock.
if (!app.isPackaged || process.env.VOCS_CODE_USER_DATA) app.setPath('userData', identity.userDataDir);

let windowController: MainWindowController | null = null;
let sessions: SessionManager | null = null;
let terminals: TerminalManager | null = null;
let remoteHost: RemoteHost | null = null;
let updater: UpdateService | null = null;
let closeGuard: CloseGuard | null = null;
let processErrorHandlersInstalled = false;

/** Console-only until userData is known (see main()), then also a rotating file under logs/. */
let log: Logger = (level, message) => {
  if (level === 'debug' && !isDev && !process.env.VOCS_CODE_DEBUG) return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

function startDesktopApp(): void {
  // Install before the async startup chain so failures while loading settings, secrets, or the
  // window are captured by the console fallback and then automatically use the file logger.
  installProcessErrorHandlers();

  if (!app.requestSingleInstanceLock()) {
    log('warn', 'another Vocs Code instance is already running for this user-data directory; quitting');
    app.quit();
  } else {
    app.on('second-instance', () => {
      log('info', 'a second launch was redirected to this instance');
      windowController?.focus();
    });
    app.whenReady().then(() => main()).catch((e) => {
      log('error', `startup failed: ${describeError(e)}`);
      app.quit();
    });
  }
}

startDesktopApp();

async function main(): Promise<void> {
  const activeRendererFile = path.join(here, '../renderer/index.html');
  const activeRendererEntry = new URL(isDev ? process.env.ELECTRON_RENDERER_URL! : pathToFileURL(activeRendererFile));
  const activeRendererDocument = activeRendererEntry.href.split('#', 1)[0] ?? activeRendererEntry.href;
  const activeLocalControlDocument = !isDev || (activeRendererEntry.protocol === 'http:' && !activeRendererEntry.username && !activeRendererEntry.password &&
    ['localhost', '127.0.0.1', '[::1]'].includes(activeRendererEntry.hostname)) ? activeRendererDocument : undefined;
  // Test hooks: optionally quit after a delay. (The user-data override is applied before the lock above.)
  if (process.env.VOCS_CODE_AUTOQUIT) setTimeout(() => app.quit(), Number(process.env.VOCS_CODE_AUTOQUIT));
  const userData = app.getPath('userData');
  const logsDir = path.join(userData, 'logs');
  const debugLogging = isDev || !!process.env.VOCS_CODE_DEBUG;
  const logger = createLogger(logsDir, debugLogging);
  log = logger.log;
  // Every subsystem gets a closure, not the function, so nothing keeps the console-only bootstrap logger.
  const logTo: Logger = (level, message) => log(level, message);
  const diagnostics = new DiagnosticsLogger(logsDir, {
    debug: debugLogging,
    onError: (error) => logTo('warn', `diagnostics log write failed: ${describeError(error)}`)
  });
  diagnostics.emit({
    level: 'info',
    subsystem: 'boot',
    event: 'boot.start',
    meta: {
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged
    }
  });
  log('info', `Vocs Code ${app.getVersion()} starting (electron ${process.versions.electron}, node ${process.versions.node}, ${process.platform} ${process.arch}${app.isPackaged ? ', packaged' : ', development'})`);
  log('info', `user data: ${userData}`);
  if (logger.file) log('info', `log file: ${logger.file}`);
  else log('warn', 'log file could not be opened; this run is logging to the console only');
  // A blocked main process is a window that takes no input; leave a trace when that happens.
  watchEventLoop(logTo, undefined, undefined, diagnostics);
  const flushIncidents = incidentWriter(logsDir, app.getVersion());
  const incidentTimer = setInterval(() => void flushIncidents(), 60_000).unref();
  setGitLog(logTo);
  setGitDiagnostics(diagnostics);
  installAppProcessHandlers();
  const settings = new SettingsStore(userData, logTo);
  // The relay identity, a Vocs sign-in kept on this computer and a Vocs MCP Hub connection never
  // fall back to obfuscated storage on disk: without a real OS keychain they live for this run only.
  const secrets = new SecretStore(userData, logTo, { sessionOnly: ['remote-host', 'remote-enroll'], keychainOnly: [...VOCS_ACCOUNT_VAULT_IDS, ...VOCS_HUB_VAULT_IDS, ...connectorVaultIds] });
  const store = new SessionStore(userData, logTo, diagnostics);
  await Promise.all([
    diagnostics.span({ subsystem: 'boot', event: 'boot.settings_load' }, () => settings.load()),
    diagnostics.span({ subsystem: 'boot', event: 'boot.secrets_load' }, () => secrets.load()),
    diagnostics.span({ subsystem: 'boot', event: 'boot.store_load' }, () => store.load())
  ]);
  const purgeGrants = () => forgetInactive(settings.get().mcpServers ?? [], secrets).catch(() => log('warn', 'Could not erase an inactive connector grant.'));
  await purgeGrants();
  settings.onChange(() => { void purgeGrants(); });
  const currentWindow = () => windowController?.getWindow() ?? null;
  // Vocs MCP Hub connections: a refresh token in the keychain, access tokens in memory, and a
  // loopback proxy for sessions. Restoring reads the vault only; the first proxied call renews.
  const vocsAccountChanged = () => pushToRenderer(currentWindow(), PUSH_CHANNELS.vocsAccountChanged, null);
  const vocsHub = createVocsHub({ changed: vocsAccountChanged, realm: vocsAccountRealm(), openExternal: (url) => shell.openExternal(url), vault: secrets, isOnline: () => net.isOnline(), log: logTo });
  void vocsHub.restore();
  const projects = projectSessions(store);
  // The app's own instruction layer (Settings → Instructions), shared by the session manager and
  // the settings handlers so both read the same files.
  const appInstructions = new AppInstructions(userData, logTo);
  // Shared worker-thread SQLite host owning search.db, intelligence/memory.db, and analytics-executions.db off the UI thread.
  const sqliteWorker = new SqliteWorkerHost({ log: logTo, diagnostics });
  const analytics = new AnalyticsStore(userData, { log: logTo, worker: sqliteWorker, diagnostics });
  const providers = settings.get().providers;
  const analyticsReady = diagnostics.span({ subsystem: 'boot', event: 'boot.analytics_load' }, async () => {
    await analytics.load(store.list(), (id) => store.readTranscript(id), providers, {
      transcriptStamp: (id) => store.transcriptStamp(id)
    });
    // Spend the Claude adapter recorded at the CLI's fallback rates before it priced third-party
    // models from the app catalog is corrected here, once and before anything reads it.
    if (analytics.repricedSessions.length) {
      await repriceClaudeFallbackTranscripts(analytics.repricedSessions, store, providers, logTo);
    }
  });

  // Deep search index: derived from transcripts, so it lives beside them and rebuilds itself.
  const search = new SearchIndex(userData, { store, log, worker: sqliteWorker });
  const searchReady = diagnostics.span({ subsystem: 'sqlite', event: 'boot.search_init' }, () => search.init());
  // Assigned further down; a deleted session takes its capability and its unverified memory with it.
  let intelligence: IntelligenceService | null = null;
  let intelligenceGateway: IntelligenceGateway | null = null;
  let passiveLearning: PassiveLearning | null = null;
  store.hooks = {
    prepareAppend: (id, item) => passiveLearning?.prepare(id, item),
    onAppend: (id, item) => search.indexItem(id, item),
    onRewrite: (id, replacement) => {
      passiveLearning?.discard(id);
      search.resyncSession(id);
      if (replacement && intelligence) {
        void intelligence
          .onTranscriptRewritten(id, replacement)
          .then((removed) => {
            if (removed > 0) pushToRenderer(currentWindow(), PUSH_CHANNELS.projectMemoryChanged, { sessionId: id });
          })
          .catch((error) => log('warn', `intelligence: transcript rewrite cleanup failed: ${describeError(error)}`));
      }
    },
    onRemove: (id) => {
      passiveLearning?.discard(id);
      void search.dropSession(id);
      intelligenceGateway?.revoke(id);
      if (intelligence) {
        void intelligence
          .onSessionRemoved(id)
          .catch((error) => log('warn', `intelligence: session removal cleanup failed: ${describeError(error)}`));
      }
    }
  };

  // out/main/index.js → two levels up is the app root both in development and inside app.asar.
  // (app.getAppPath() returns out/main when launched as `electron out/main/index.js`.)
  const appRoot = path.resolve(here, '..', '..');
  registerAppUserModelId(appRoot, identity, logTo);
  const runtime = new RuntimeResolver(
    {
      appRuntimeDir: path.join(userData, 'runtime'),
      resourcesDir: app.isPackaged ? process.resourcesPath : path.join(appRoot, 'resources'),
      appRoot
    },
    () => settings.get()
  );
  // Retire Mission and Assignment state, preserving worktrees with unsaved or unpublished work.
  void retireLegacyMissionData(userData, log, [...settings.get().folders, ...store.list().map((s) => s.config?.projectRoot)]);

  // Prefer an installed `gitnexus`; otherwise run it through npx. Resolved lazily on first use so
  // cold startup does not scan PATH synchronously.
  const resolveGitnexusTool = () => {
    const gitnexusBinary = which('gitnexus');
    const npxBinary = gitnexusBinary ? null : which('npx');
    return { gitnexusBinary, npxBinary };
  };
  const sharedGitnexus = new SharedGitnexusServer({
    resolve: () => {
      const { gitnexusBinary, npxBinary } = resolveGitnexusTool();
      return {
        command: gitnexusBinary ?? npxBinary ?? 'npx',
        baseArgs: gitnexusBinary ? ['serve'] : ['-y', 'gitnexus@latest', 'serve']
      };
    },
    log: logTo
  });
  const gitnexusIndexer = new GitnexusIndexer({
    resolve: () => {
      const { gitnexusBinary, npxBinary } = resolveGitnexusTool();
      return {
        command: gitnexusBinary ?? npxBinary,
        baseArgs: gitnexusBinary ? [] : ['-y', 'gitnexus@latest']
      };
    },
    enabled: (projectRoot) => {
      const current = settings.get();
      if ((current.mcpDisabledBuiltins ?? []).includes(GITNEXUS_SERVER_ID)) return false;
      return !(current.mcpProjectState?.[projectRoot]?.disabledBuiltin ?? []).includes(GITNEXUS_SERVER_ID);
    },
    indexed: async ({ cwd, projectRoot }) =>
      isGitnexusIndexed(await readGitnexusRegistry(realGitnexusHome()), { projectRoot, cwd }),
    log: logTo
  });

  // Layer 2 project knowledge: the wiki store, its background jobs, and the digest every new
  // session may be primed with. The MCP server it feeds is a built-in, materialized per session.
  const transcriptLines = async (sessionId: string): Promise<string[]> => {
    const items = await store.readTranscript(sessionId);
    const lines: string[] = [];
    for (const item of items.slice(-60)) {
      if (item.kind === 'user') lines.push(`user: ${item.text.slice(0, 500)}`);
      else if (item.kind === 'assistant' && item.text.trim()) lines.push(`assistant: ${item.text.slice(0, 500)}`);
      else if (item.kind === 'tool') lines.push(`tool ${item.name} [${item.status}] ${(item.summary ?? item.title ?? '').slice(0, 200)}`);
      else if (item.kind === 'turn' && item.error) lines.push(`turn ${item.status}: ${item.error.slice(0, 200)}`);
    }
    return lines;
  };
  const knowledgeCompleter = createKnowledgeCompleter({ settings: () => settings.get(), getSecret: providerSecrets((id) => secrets.get(id)), log });
  const knowledge = new KnowledgeService({
    log,
    settings: () => settings.get(),
    transcript: transcriptLines,
    synth: {
      completer: knowledgeCompleter
    },
    anchors: createGitnexusAnchorResolver({
      // A cold shared server is started lazily; the panel must not wait on it forever.
      url: () => Promise.race([sharedGitnexus.ensure(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000))]),
      repoName: async (scope) => {
        const registry = await readGitnexusRegistry(realGitnexusHome());
        const entry = visibleGitnexusEntries(registry, { projectRoot: scope.projectRoot, cwd: scope.cwd, sharedRoots: gitnexusSharedRoots(settings.get()) })[0];
        return entry?.name ?? null;
      },
      log
    })
  });

  // The intelligence core: stable project identity and collections, the memory ledger, the local
  // Graphify cache, and the gateway. Passive turn capture stays on-device; model-assisted
  // wiki jobs and session reflection are separate paths.
  const intelligenceDir = path.join(userData, 'intelligence');
  const knowledgeUsage = new KnowledgeUsage(intelligenceDir, { log });
  const knowledgeUsageReady = knowledgeUsage.load();
  const projectRegistry = new ProjectRegistry(intelligenceDir, { log, facts: (root) => gitIdentityFacts(root) });
  const memoryStore = new MemoryStore(intelligenceDir, { log, worker: sqliteWorker });
  const memoryReady = diagnostics.span({ subsystem: 'sqlite', event: 'boot.memory_init' }, () => memoryStore.init());
  const graphPayload = app.isPackaged ? runtime.resource('graphify-runtime') : runtime.resource('graphify-runtime', `${process.platform}-${process.arch}`);
  const graphPython = path.join(graphPayload, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  const graphLauncher = path.join(graphPayload, 'launch.py');
  // Never launch a PATH executable or a saved override in an automatic indexer.
  const graphCommand = () => existsSync(graphPython) && existsSync(graphLauncher) ? graphPython : null;
  const graphify = new GraphifyProvider({
    command: graphCommand,
    commandArgs: ['-I', '-S', '-B', graphLauncher],
    requireVersion: TESTED_GRAPHIFY_VERSION,
    cacheRoot: path.join(intelligenceDir, 'graphs'),
    headRevision: graphHead,
    revisionStamp: graphHeadStamp,
    snapshot: snapshotCommittedCode,
    timeoutMs: 180_000,
    log
  });
  intelligence = new IntelligenceService({
    log,
    settings: () => settings.get(),
    knowledge,
    registry: projectRegistry,
    memory: memoryStore,
    graph: graphify,
    sessions: projects.knowledgeSessions,
    history: (query, sessionIds, limit, opts) => search.recall({ q: query, sessionIds, limit, strict: opts?.strict }),
    transcript: transcriptLines,
    completer: knowledgeCompleter,
    git: {
      head: async (cwd) => (await gitIdentityFacts(cwd)).head ?? null,
      resolveCommit: (cwd, revision) => gitResolveCommit(cwd, revision)
    },
    gatewayState: () => intelligenceGateway?.state() ?? { listening: false, sessions: 0 }
  });
  const intelligenceCore = intelligence;
  passiveLearning = new PassiveLearning({
    enabled: () => memoryStore.available && settings.get().intelligence?.reflection === 'local',
    session: projects.session,
    capture: async (ctx, observation, current) => {
      if (await intelligenceCore.captureLocalTurn(ctx, observation, current)) {
        pushToRenderer(currentWindow(), PUSH_CHANNELS.projectMemoryChanged, { sessionId: ctx.sessionId });
      }
    },
    failed: () => log('warn', 'intelligence: could not save a local learning note')
  });
  const graphSettings = () => resolveIntelligenceSettings(settings.get().intelligence).graphify;
  const graphSession = projects.graphSession;
  const graphScheduler = new GraphScheduler({
    enabled: () => graphSettings().enabled && graphCommand() !== null,
    refresh: async (id, signal) => {
      const meta = graphSession(id);
      if (meta) await intelligenceCore.refreshGraph({ sessionId: id, projectRoot: meta.config.projectRoot, cwd: meta.cwd }, signal);
    },
    onError: (error) => log('debug', `Graphify refresh could not be scheduled: ${describeError(error)}`)
  });
  const selectGraphSession = (id: string | null) => {
    const meta = id ? graphSession(id) : null;
    graphScheduler.select(meta?.id ?? null, meta ? JSON.stringify([normalizeRoot(meta.config.projectRoot), normalizeRoot(meta.cwd)]) : undefined);
  };
  intelligenceGateway = new IntelligenceGateway({
    log,
    enabled: () => resolveIntelligenceSettings(settings.get().intelligence).gateway,
    // Scope comes from live app state. Plans can read but not write, and widening scope only
    // queues a request. Deleting durable memory is a desktop-owner action.
    session: (sessionId) => {
      const meta = projects.intelligenceSession(sessionId);
      if (!meta) return null;
      return {
        sessionId,
        projectRoot: meta.config.projectRoot,
        cwd: meta.cwd,
        ...(meta.worktreeBranch ? { branch: meta.worktreeBranch } : {}),
        actions: meta.config.permissionMode === 'plan' ? ['read'] : ['read', 'record', 'promote'],
        allowCollections: resolveIntelligenceSettings(settings.get().intelligence).collections
      };
    },
    beginUsage: (session, tool) => knowledgeUsage.begin(session, 'agent', tool),
    call: (session, tool, args, signal, observe) => callIntelligenceTool({ intelligence: intelligenceCore, knowledge }, session, tool, args, signal, observe)
  });
  const gatewayReady = intelligenceGateway.start();
  const memoryGateway = intelligenceGateway;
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
  // Declared before the manager so the push callbacks can reach it; assigned once the relay host
  // exists (the callbacks only fire on real activity, long after boot).
  let analyticsSync: AnalyticsSync | null = null;
  let processesRef: ProcessTracker | null = null;
  let quitting = false;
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
  const routines = new RoutineScheduler(new RoutineStore(userData, logTo), {
    state: (id) => sessions?.routineState(id) ?? 'missing',
    deliver: async (id, routine, mode, delivery) => {
      if (!sessions) throw new Error('Sessions are unavailable.');
      if (await bots?.keepRoutine(id, routine)) return;
      await sessions.deliverRoutine(id, routine, mode, delivery);
    }
  }, logTo);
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
  const worktreeLeases = new WorktreeLeaseManager({ diagnostics, log: logTo });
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
      if (quitting || signal.aborted) return undefined;
      // The last cadence sample may predate a supervisor just spawned by the finishing turn.
      const raw = await processSource.snapshot();
      if (quitting || signal.aborted) return undefined;
      const leads = builderLeads();
      const items = await readBuilderActivity(leads, new Map(raw.map(({ pid, startedAt }) => [pid, startedAt])), cwd);
      if (quitting || signal.aborted || !leadsUnchanged(leads)) return undefined;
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
      analyticsSync?.notify();
      pushAll(PUSH_CHANNELS.sessionsChanged, list);
    },
    notify: notifySession,
    log
  });

  const sessionsRef = sessions;

  const pushAll = (channel: string, payload: unknown) => pushToRenderer(currentWindow(), channel, payload);

  const botService = bots = new BotService({
    userData,
    store: new BotStore(userData, logTo),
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
    log: logTo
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
      if (asked) windowController?.focus();
      else currentWindow()?.flashFrame(true);
    },
    askNatively: async ({ work }) => {
      const window = currentWindow();
      const options: Electron.MessageBoxOptions = {
        type: 'question', title: APP_NAME, message: 'Close Vocs Code?', detail: [closeQuestion(work), '', ...closeList(work), '', ...closeHeldUp(work), '', 'If you let it wait and change your mind, close the window again.'].join('\n').trim(),
        buttons: ['Keep it open', closeWhenDone(work), 'Close anyway'], defaultId: 0, cancelId: 0, noLink: true
      };
      const { response } = await (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
      return (['keep', 'wait', 'close'] as const)[response] ?? 'keep';
    },
    quit: () => app.quit(),
    log
  });
  closeGuard = guard;
  const holdClose = (): boolean => !quitting && warnsBeforeClosing(process.env) && guard.hold();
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
      if (quitting || scanningBuilders) return;
      scanningBuilders = true;
      const leads = builderLeads();
      const revision = turnScanRevision;
      const snapshot = new Map(raw.map(({ pid, startedAt }) => [pid, startedAt]));
      void readBuilderActivity(leads, snapshot).then((items) => {
        // A move, archive or new session can change cwd fallback while Git or disk reads are pending.
        if (!quitting && revision === turnScanRevision && leadsUnchanged(leads)) sessionsRef.replaceBuilderActivity(items);
      }).catch((e) => log('warn', `Builder activity sample failed: ${String(e)}`)).finally(() => {
        scanningBuilders = false;
      });
    },
    log
  });
  processesRef = processes;
  processes.start();

  // In-app auto-update (issue #198): packaged builds only — never in dev, and opt-out for e2e runs.
  // The startup check is deferred a beat so the first paint and git reads do not share its network.
  if (app.isPackaged && !process.env.VOCS_CODE_UPDATER_DISABLE) {
    const facade = electronUpdaterFacade(logTo);
    updater = new UpdateService({
      // Installing an update already asked.
      facade: { ...facade, quitAndInstall: () => { guard.letPass(60_000); facade.quitAndInstall(); } },
      isPackaged: true,
      isAnySessionLive: () => !!sessionsRef.list().some((s) => s.status === 'starting' || s.status === 'running' || s.status === 'awaiting' || hasOngoingWork(s)),
      push: (state) => pushAll(PUSH_CHANNELS.updateState, state),
      log
    });
    sessionsChangedHooks.push(() => updater?.notifySessionsChanged());
    updater.startChecking();
    log('info', 'in-app updates enabled (GitHub Releases)');
  } else {
    log('debug', 'in-app updates disabled: unpackaged build' + (process.env.VOCS_CODE_UPDATER_DISABLE ? ' or VOCS_CODE_UPDATER_DISABLE' : ''));
  }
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

  // The control resource guard needs the registry lazily, since registerIpc consumes the control
  // service and the relay host.
  let registryRef: import('./handlers').HandlerRegistry | null = null;
  const controlJournal = new ControlJournal(userData);
  const controlJournalReady = controlJournal.load().catch(() => log('warn', 'External control journal unavailable; automation is disabled.'));
  const guardControlResource: ControlResourceGuard = async (resource) => {
    if (!registryRef?.assertControlResource) throw new Error('Control resource guard is unavailable.');
    await registryRef.assertControlResource(resource);
  };
  const control = new ControlService({
    journal: controlJournal, sessions: sessionsRef, settings: () => settings.get(), guard: guardControlResource,
  });
  const localControl = new LocalControl({
    supported: process.platform === 'win32', userData, roots: () => settings.get().folders,
    sessions: sessionsRef, guard: guardControlResource,
    open: windowsLocalPipe(runtime.resource('control', 'windows-pipe.ps1')),
  });
  // The relay connection (docs/CONTROL-MCP.md): external MCP controllers reach this computer over it
  // and the analytics dashboard receives snapshots through it.
  remoteHost = new RemoteHost({
    control,
    secrets: { get: (key) => secrets.get(key), set: (key, value) => secrets.set(key, value) },
    pushState: () => pushAll(PUSH_CHANNELS.remoteState, remoteHost!.state()),
    log,
    onOnline: () => analyticsSync?.connected()
  });
  // What the retired paired-browser access left on this computer: local cleanup only, before the
  // deferred relay resume, so a computer whose connection is off stays off.
  await retireLegacyRemoteState({ secrets, host: remoteHost, userData, log });

  // Seeded analytics runs must not contact GitHub or overwrite their cached PRs.
  const pullRequests = process.env.VOCS_CODE_PR_ANALYTICS_DISABLE === '1' ? undefined : new PullRequestService({
    store: analytics,
    projectFolders: () => [...settings.get().folders, ...projects.projectRoots()],
    changed: () => pushAll(PUSH_CHANNELS.sessionsChanged, sessionsRef.list()),
    log
  });

  // The code.vocs.io dashboard (docs/WEB-DASHBOARD.md): a connected computer uploads its analytics
  // snapshot unless sharing is off. Nothing is sent while remote access is off or unregistered.
  analyticsSync = new AnalyticsSync({
    snapshot: () => analytics.snapshotAsync({ appVersion: app.getVersion(), platform: `${process.platform} ${process.arch}` }),
    request: (requestPath, init) => remoteHost!.analyticsRequest(requestPath, init),
    sharing: () => settings.get().remote?.shareAnalytics !== false,
    onHeartbeat: () => { void pullRequests?.refresh(); },
    log
  });
  analyticsSync.start();

  // Built here, not in the registry, because it needs the OS vault; restored after the window opens.
  const vocsAccount = createVocsAccount({ changed: vocsAccountChanged, realm: vocsAccountRealm(), openExternal: (url) => shell.openExternal(url), vault: secrets, isOnline: () => net.isOnline(), hub: vocsHub });
  // Bundled v* playbook skills → harness skill folders. Runs in the background; a status read from
  // the renderer waits for it. Isolated profiles (E2E) skip it unless VOCS_CODE_SKILL_SYNC=1.
  const skillPack = new SkillPackService({ settings, log });
  void skillPack.sync().catch((e) => log('warn', `skill pack sync failed: ${e instanceof Error ? e.message : String(e)}`));

  const registry = registerIpc({
    vocsAccount,
    settings,
    secrets,
    sessions,
    bots: botService,
    keepAwake,
    terminals,
    runtime,
    analytics,
    pullRequests,
    search,
    knowledge,
    intelligence: intelligenceCore,
    knowledgeUsage,
    revokeMemoryGrants: () => memoryGateway.revokeAll(),
    gitnexusIndexer,
    appInstructions,
    remote: remoteHost,
    control,
    localControl,
    localControlDocument: activeLocalControlDocument,
    desktopFocus,
    analyticsSync,
    updater: updater ?? undefined,
    processes,
    closing: guard,
    skillPack,
    modelCatalog,
    diagnostics,
    getWindow: currentWindow,
    log
  });
  registryRef = registry;
  // Daily background check for npm-installed harness CLIs, with optional auto-update strictly for
  // app-runtime binaries. Skipped in offline/E2E runs where updater checks are disabled.
  let harnessUpdateScheduler: HarnessUpdateScheduler | null = null;
  if (!process.env.VOCS_CODE_UPDATER_DISABLE && !e2eQuiet) {
    harnessUpdateScheduler = new HarnessUpdateScheduler({
      checkUpdates: () => runtime.checkUpdates(['claude', 'codex', 'pi', 'acp']),
      availability: () => registry.invoke('harness:availability', { refresh: false }, 'desktop') as Promise<Partial<Record<import('../shared/types').HarnessId, import('../shared/types').HarnessAvailability>>>,
      install: (id) => registry.invoke('harness:install', { id }, 'desktop') as Promise<{ ok: boolean; log: string }>,
      autoUpdateEnabled: () => settings.get().autoUpdateManagedHarnesses === true,
      hasActiveSession: (pkg) => sessions?.hasLiveHarness(harnessesUsingPackage(pkg)) ?? false,
      onInstalled: async (packages) => {
        await Promise.all(modelRefreshTargets(packages).map((harness) =>
          registry.invoke('harness:models', { harness, refresh: true }, 'desktop').catch((e) => {
            log('debug', `post-auto-update model refresh for ${harness} failed: ${describeError(e)}`);
          })
        ));
      },
      push: (updates) => pushAll(PUSH_CHANNELS.harnessUpdatesChanged, updates),
      log
    });
    harnessUpdateScheduler.start();
  }

  await Promise.all([
    analyticsReady,
    searchReady,
    memoryReady,
    knowledgeUsageReady,
    gatewayReady,
    terminalsReady,
    controlJournalReady
  ]);

  const watchRenderer = (contents: Electron.WebContents) => {
    forgetVisibleOnRendererReset(contents, desktopFocus);
    const cancelEnable = () => localControl.cancelPendingEnable();
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) cancelEnable();
    });
    contents.on('did-finish-load', () => {
      processes.republishSummary();
    });
    contents.on('render-process-gone', cancelEnable);
    contents.once('destroyed', cancelEnable);
  };
  const winController = new MainWindowController({
    appName: APP_NAME,
    appRoot,
    preloadPath: resolvePreloadPath(here),
    rendererFile: activeRendererFile,
    rendererEntry: activeRendererEntry,
    rendererDocument: activeRendererDocument,
    isDev,
    e2eQuiet,
    identity,
    settings,
    log: logTo,
    onWindowFocus: (focused) => {
      desktopFocus.setWindowFocused(focused);
      botService.windowFocused(focused);
    },
    watchRenderer,
    onDidStartLoading: () => terminals?.detachAll(),
    holdClose: () => process.platform !== 'darwin' && holdClose(),
    onSystemEnding: () => {
      log('info', 'the system is shutting down or signing out');
      // It only asks here, and says so when it does. Until then a click on X is the user's again.
      guard.letPass(5000);
      botService.systemEnding();
    },
    onSystemEnd: () => {
      log('info', 'the system is ending the app');
      guard.letGo();
      void botService.close().catch((error) => log('warn', `bots: could not save before the system ended the app: ${describeError(error)}`));
    }
  });
  windowController = winController;

  let lastGraphSettings = JSON.stringify(graphSettings());
  let lastReflection = settings.get().intelligence?.reflection;
  settings.onChange((s) => {
    if (s.intelligence?.reflection !== lastReflection) {
      lastReflection = s.intelligence?.reflection;
      passiveLearning?.reset();
    }
    localControl.projectsChanged();
    const nextGraphSettings = JSON.stringify(graphSettings());
    if (nextGraphSettings !== lastGraphSettings) {
      lastGraphSettings = nextGraphSettings;
      void graphify.cancel();
      graphScheduler.settingsChanged();
    }
    winController.applySettings(s);
    terminals?.updateSettings(s.terminal);
  });
  winController.applySettings(settings.get());

  // The window is frameless with an in-app title bar; on Windows/Linux the OS still paints the caption
  // buttons over it, so their colors have to follow the theme.
  nativeTheme.on('updated', () => winController.applyChrome());

  // No native menu bar: File/Edit/View/Help live in the custom title bar. macOS keeps its
  // application menu because the system requires one for the app menu and standard shortcuts.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);

  // Desktop owner only: routine management is not exposed over the remote transport.
  const disposeRoutineIpc = registerRoutineHandlers<IpcMainInvokeEvent>(ipcMain, routines,
    () => currentWindow()?.webContents, (channel, payload) => pushToRenderer(currentWindow(), channel, payload));
  void routines.start().catch((error) => log('warn', `routines: startup failed: ${describeError(error)}`));
  // Looked for before any session starts, so none in use is among them.
  void clearReviewFolders(leftReviewFolders(path.join(userData, 'sessions')), (message, signInLeft) => {
    log('warn', message);
    if (Notification.isSupported()) new Notification({ title: signInLeft ? 'A copy of your Pi sign-in is still there' : 'A review’s temporary folder is still there', body: message }).show();
  });
  void botService.start().catch((error) => log('warn', `bots: startup failed: ${describeError(error)}`));
  const worktreeLifecycle = new WorktreeLifecycleManager({
    sessionsRoot: path.join(userData, 'sessions'),
    projectRoots: () => [...settings.get().folders, ...projects.projectRoots()],
    listSessions: () => sessionsRef.list({ refreshGit: false }),
    activeSessionIds: () => sessionsRef.activeSessionIds(),
    botInUse: () => botService.inUse(),
    leasedFolders: () => worktreeLeases.leasedFolders(),
    recordRestorePoint: (point) => botService.recordRestorePoint(point),
    diagnostics,
    log: logTo
  });
  worktreeLifecycle.start();

  winController.open();
  // Resume the relay connection across restarts AFTER opening the window so a slow/offline relay
  // never blocks first paint; check quitting and current settings right before connecting so
  // Disable/Quit wins. The relay is always relayUrl().
  const activeRemoteHost = remoteHost;
  if (settings.get().remote?.enabled && activeRemoteHost) {
    void (async () => {
      try {
        if (quitting || !settings.get().remote?.enabled) return;
        await activeRemoteHost.enable(relayUrl());
      } catch (e) {
        log('warn', `remote reconnect after startup failed: ${describeError(e)}`);
      }
    })();
  }
  setTimeout(() => { void pullRequests?.refresh({ ifStale: true }); }, ANALYTICS_FIRST_SYNC_MS).unref();
  // A sign-in kept on this computer renews in the background; Settings shows "restoring" meanwhile.
  void vocsAccount.restore().catch(() => undefined);

  const readyMs = Math.round(process.uptime() * 1000);
  diagnostics.emit({
    level: 'info',
    subsystem: 'boot',
    event: 'boot.ready',
    durationMs: readyMs,
    ok: true,
    meta: { sessions: store.list().length, terminals: terminals.list().length }
  });
  log('info', `ready in ${readyMs}ms: ${store.list().length} session(s), ${terminals.list().length} terminal tab(s)`);

  // History written before a fork stopped inheriting its source's spend is corrected here rather
  // than in `analytics.load` with the other repairs: this one reads every transcript, so it runs
  // asynchronously once the window is up.
  if (analytics.forkSweepPending) void reconcileForkInheritance(analytics, {
    list: () => store.list(), readTranscript: (id) => store.readTranscript(id),
    repriceTurns: store.repriceTurns.bind(store), persist: store.persist.bind(store)
  }, logTo);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) winController.open();
  });
  app.on('window-all-closed', () => {
    // macOS convention: stay resident so the 'activate' dock handler can reopen a window.
    log('debug', 'all windows closed');
    if (process.platform === 'darwin') return;
    // The window is gone, so whoever closed it was asked, or had nothing to be asked about.
    guard.letGo();
    app.quit();
  });
  app.on('before-quit', (e) => {
    if (quitting) return;
    if (holdClose()) {
      e.preventDefault();
      return;
    }
    quitting = true;
    e.preventDefault();
    harnessUpdateScheduler?.stop();
    disposeRoutineIpc();
    clearInterval(incidentTimer);
    const drained = Promise.all([
      withTimeout(botService.close(), 3000, 'Bots shutdown').catch((error) => log('warn', describeError(error))),
      withTimeout(routines.stop(), 3000, 'Routine shutdown').catch((error) => log('warn', describeError(error)))
    ]);
    void drained.then(() => runGracefulShutdown({
      localControl,
      keepAwake,
      updater,
      analyticsSync,
      remoteHost,
      sessions,
      analytics,
      terminals,
      search,
      intelligenceGateway,
      graphScheduler,
      graphify,
      passiveLearning,
      memoryStore,
      sqliteWorker,
      knowledgeUsage,
      registry,
      sharedGitnexus,
      processes,
      worktreeLifecycle,
      diagnostics,
      log: logTo
    })).then(() => withTimeout(flushIncidents(true), 1000, 'Diagnostics shutdown')
      .catch(() => log('warn', 'Diagnostics drain timed out')))
      .then(() => withTimeout(botService.updateHeld(), 15_000, 'Local branch update').catch((error) => log('warn', describeError(error))))
      .then(() => app.exit(0));
  });
}

/** Keep process-level failures visible in packaged builds instead of leaving them in a console. */
function installProcessErrorHandlers(): void {
  if (processErrorHandlersInstalled) return;
  processErrorHandlersInstalled = true;
  process.on('unhandledRejection', (reason) => log('warn', `unhandled rejection: ${describeError(reason)}`));
  process.on('uncaughtException', (error) => {
    log('error', `uncaught exception: ${describeError(error)}`);
    closeGuard?.letGo();
    if (app.isReady()) app.quit();
    else process.exitCode = 1;
  });
  process.on('warning', (warning) => log('warn', `node warning: ${warning.name}: ${warning.message}`));
}

/** Chromium helper processes (GPU, utility, renderer) dying is otherwise a silent blank window or dead terminal. */
function installAppProcessHandlers(): void {
  app.on('child-process-gone', (_e, details) => {
    const level = details.reason === 'clean-exit' || details.reason === 'killed' ? 'info' : 'error';
    log(level, `${details.type} process gone: ${details.reason}${details.exitCode !== undefined ? ` (exit code ${details.exitCode})` : ''}${details.name ? ` [${details.name}]` : ''}${details.serviceName ? ` service=${details.serviceName}` : ''}`);
  });
  app.on('render-process-gone', (_e, contents, details) => {
    // The main window's renderer is reported (and reloaded) by RendererRecovery; this catches any
    // other webContents.
    if (contents === windowController?.getWindow()?.webContents) return;
    log('error', `a renderer process is gone: ${details.reason} (exit code ${details.exitCode})`);
  });
}
