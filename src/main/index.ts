/** Electron entry point: app lifecycle, service composition, logging, and graceful shutdown. */
import { scrubInheritedSessionId } from './session-env';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserWindow, Menu, Notification, app, ipcMain, dialog, nativeTheme, net, powerMonitor, powerSaveBlocker, shell, type IpcMainInvokeEvent } from 'electron';
import { PUSH_CHANNELS } from '../shared/ipc';
import { reconcileForkInheritance } from './analytics-migrations';
import type { CloseGuard } from './close-guard';
import { forgetVisibleOnRendererReset } from './desktop-focus';
import { incidentWriter } from './incidents';
import { DiagnosticsLogger } from './diagnostics';
import { watchEventLoop } from './diag';
import { LagRecorder } from './lag-record';
import { setGitDiagnostics, setGitLog } from './git';
import { resolveAppIdentity } from './identity';
import { pushToRenderer } from './ipc';
import { registerRoutineHandlers } from './handlers/routines';
import { createLogger, describeError, type Logger } from './log';
import { RuntimeResolver } from './runtime';
import { clearReviewFolders, leftReviewFolders } from './harness/review-folder';
import { vocsAccountRealm } from './vocs-account';
import { createVocsHub } from './vocs-hub';
import { WorktreeLifecycleManager } from './worktree-lifecycle';
import { retireLegacyMissionData } from './legacy-mission';
import { ANALYTICS_FIRST_SYNC_MS } from './remote/analytics-sync';
import { relayUrl } from './remote/relay-url';
import { MainWindowController, resolvePreloadPath } from './window';
import { registerAppUserModelId } from './windows-shell-identity';
import type { BootContext } from './boot/context';
import { startIntelligence } from './boot/intelligence';
import { startRemoteAndUpdates } from './boot/remote-and-updates';
import { startSessionsAndBots } from './boot/sessions-and-bots';
import { installQuitHandlers } from './boot/shutdown';
import { loadStores, openDerivedStores } from './boot/storage';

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
  const lagRecorder = new LagRecorder(diagnostics, logTo, () => app.getAppMetrics());
  lagRecorder.start();
  powerMonitor.on('suspend', () => lagRecorder.slept());
  powerMonitor.on('resume', () => lagRecorder.slept());
  watchEventLoop(logTo, undefined, undefined, diagnostics, lagRecorder);
  const flushIncidents = incidentWriter(logsDir, app.getVersion());
  const incidentTimer = setInterval(() => void flushIncidents(), 60_000).unref();
  setGitLog(logTo);
  setGitDiagnostics(diagnostics);
  installAppProcessHandlers();
  const currentWindow = () => windowController?.getWindow() ?? null;
  const pushAll = (channel: string, payload: unknown) => pushToRenderer(currentWindow(), channel, payload);
  const context: BootContext = { userData, log: logTo, diagnostics, lagRecorder, currentWindow, pushAll };
  let quitting = false;
  const isQuitting = () => quitting;

  const stores = await loadStores(context);
  const { settings, secrets, store } = stores;
  // Vocs MCP Hub connections: a refresh token in the keychain, access tokens in memory, and a
  // loopback proxy for sessions. Restoring reads the vault only; the first proxied call renews.
  const vocsAccountChanged = () => pushToRenderer(currentWindow(), PUSH_CHANNELS.vocsAccountChanged, null);
  const vocsHub = createVocsHub({ changed: vocsAccountChanged, realm: vocsAccountRealm(), openExternal: (url) => shell.openExternal(url), vault: secrets, isOnline: () => net.isOnline(), log: logTo });
  void vocsHub.restore();
  const derived = openDerivedStores({ ...context, ...stores });
  const { projects, analytics } = derived;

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

  const intelligence = startIntelligence({ ...context, ...stores, ...derived, runtime, isPackaged: app.isPackaged });
  const { graphify, graphScheduler, graphSettings, passiveLearning } = intelligence;

  const services = startSessionsAndBots({
    ...context, ...stores, ...derived, ...intelligence, appName: APP_NAME, isDev, e2eQuiet, runtime, vocsHub,
    electron: { app, dialog, Notification, powerMonitor, powerSaveBlocker, shell },
    focusWindow: () => windowController?.focus(), isQuitting
  });
  closeGuard = services.guard;
  const { sessions, routines, worktreeLeases, botService, guard, holdClose, desktopFocus, processes, terminals } = services;
  lagRecorder.attach({ runningSessions: () => sessions.activeSessionIds().size, startedProcesses: () => processes.lastList() });

  const remote = await startRemoteAndUpdates({
    ...context, ...stores, ...derived, ...intelligence, ...services, electron: { app, net, shell }, e2eQuiet, runtime, vocsHub, vocsAccountChanged,
    localControlDocument: activeLocalControlDocument
  });
  const { localControl, remoteHost, pullRequests, vocsAccount } = remote;

  await Promise.all([
    derived.analyticsReady,
    derived.searchReady,
    intelligence.memoryReady,
    intelligence.knowledgeUsageReady,
    intelligence.gatewayReady,
    services.terminalsReady,
    remote.controlJournalReady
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
    onDidStartLoading: () => terminals.detachAll(),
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
      passiveLearning.reset();
    }
    localControl.projectsChanged();
    const nextGraphSettings = JSON.stringify(graphSettings());
    if (nextGraphSettings !== lastGraphSettings) {
      lastGraphSettings = nextGraphSettings;
      void graphify.cancel();
      graphScheduler.settingsChanged();
    }
    winController.applySettings(s);
    terminals.updateSettings(s.terminal);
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
    listSessions: () => sessions.list({ refreshGit: false }),
    activeSessionIds: () => sessions.activeSessionIds(),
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
  if (settings.get().remote?.enabled) {
    void (async () => {
      try {
        if (quitting || !settings.get().remote?.enabled) return;
        await remoteHost.enable(relayUrl());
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
  installQuitHandlers({
    ...derived, ...intelligence, ...services, ...remote, app, log: logTo, diagnostics, worktreeLifecycle, disposeRoutineIpc, incidentTimer, flushIncidents,
    isQuitting, beginQuit: () => { quitting = true; }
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
