/** Binds the transport-agnostic handler registry (handlers.ts) to Electron's ipcMain and pushes events to the renderer window. */
import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import { z } from 'zod';
import { isBotsChannel } from '../shared/bots';
import { PUSH_CHANNELS } from '../shared/ipc';
import type { ScriptedBotRunner } from './bots/scripted-seam';
import { isIntelligenceOwnerRequest } from '../shared/intelligence';
import { KEEP_AWAKE_CHANNEL } from '../shared/keep-awake';
import type { KeepAwake } from './keep-awake';
import { createHandlerRegistry, type DesktopBridge, type HandlerDeps, type HandlerRegistry } from './handlers';
import type { AnalyticsStore } from './analytics';
import type { KnowledgeService } from './knowledge/service';
import type { IntelligenceService } from './intelligence/service';
import type { KnowledgeUsage } from './intelligence/usage';
import type { RuntimeResolver } from './runtime';
import type { SearchIndex } from './search';
import type { SecretStore } from './secrets';
import type { SessionManager } from './session-manager';
import type { SettingsStore } from './settings';
import type { TerminalManager } from './terminal';
import type { RemoteHost } from './remote/host';
import type { DesktopFocusTracker } from './desktop-focus';
import type { UpdateService } from './updater';
import type { GitnexusIndexer } from './mcp';
import type { AppInstructions } from './app-instructions';
import type { VocsAccountBroker } from './vocs-account';

export interface IpcDeps {
  /** Vocs account broker built by index.ts with the OS vault; the registry builds a memory-only one otherwise. */
  vocsAccount?: VocsAccountBroker;
  settings: SettingsStore;
  secrets: SecretStore;
  sessions: SessionManager;
  keepAwake?: KeepAwake;
  terminals: TerminalManager;
  runtime: RuntimeResolver;
  analytics: AnalyticsStore;
  pullRequests?: HandlerDeps['pullRequests'];
  search: SearchIndex;
  /** Layer 2 project knowledge; absent in tests that do not exercise it. */
  knowledge?: KnowledgeService;
  /** Memory lifecycle, collections and scoped retrieval; absent in tests that do not exercise it. */
  intelligence?: IntelligenceService;
  knowledgeUsage?: KnowledgeUsage;
  revokeMemoryGrants?: () => void;
  /** Passive built-in GitNexus freshness queue. */
  gitnexusIndexer?: GitnexusIndexer;
  /** The app's own instruction layer, shared with the session manager. */
  appInstructions?: AppInstructions;
  /** Remote access host (docs/REMOTE-ACCESS.md), wired in index.ts. */
  remote?: RemoteHost;
  control?: HandlerDeps['control'];
  localControl?: HandlerDeps['localControl'];
  /** Exact trusted renderer document for local-control, Vocs Bots and Shared Skills actions (fragment ignored). */
  localControlDocument?: string;
  /** Where the desktop window is looking, mirrored to paired browsers; wired in index.ts. */
  desktopFocus?: DesktopFocusTracker;
  /** P4 offline mirror: synced/cleared when the desktop's mirror policy changes. */
  remoteMirror?: { sync(): void; disable(): void };
  analyticsSync?: { sharingChanged(): Promise<unknown> };
  /** In-app auto-update (issue #198); present only in packaged builds. */
  updater?: UpdateService;
  /** Every process the app started (the Processes panel), wired in index.ts. */
  processes?: HandlerDeps['processes'];
  skillPack?: HandlerDeps['skillPack'];
  /** Extra push sink for non-window clients (the localhost web server today, the relay later). */
  broadcast?: (channel: string, payload: unknown) => void;
  getWindow: () => BrowserWindow | null;
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

export function pushToRenderer(win: BrowserWindow | null, channel: string, payload: unknown): void {
  if (!win || win.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

/** Electron affordances for the registry, keeping handlers.ts Electron-free (and testable in plain Node). */
function desktopBridge(deps: IpcDeps): DesktopBridge {
  return {
    appVersion: () => app.getVersion(),
    isPackaged: () => app.isPackaged,
    userDataPath: () => app.getPath('userData'),
    documentsPath: () => app.getPath('documents'),
    electronVersion: () => process.versions.electron ?? 'unknown',
    openExternal: (url) => shell.openExternal(url),
    openPath: async (p) => {
      await shell.openPath(p);
    },
    showItemInFolder: (p) => shell.showItemInFolder(p),
    trashItem: (p) => shell.trashItem(p),
    showOpenDialog: (opts) => dialog.showOpenDialog(deps.getWindow() ?? (undefined as unknown as BrowserWindow), opts as unknown as Electron.OpenDialogOptions),
    showSaveDialog: (opts) => dialog.showSaveDialog(deps.getWindow() ?? (undefined as unknown as BrowserWindow), opts as unknown as Electron.SaveDialogOptions),
    notify: async (title, body) => {
      if (!deps.settings.get().notifications) return;
      const { Notification } = await import('electron');
      if (Notification.isSupported()) new Notification({ title: title.slice(0, 200), body: body.slice(0, 200), silent: true }).show();
    },
    toggleFullScreen: () => {
      const win = deps.getWindow();
      win?.setFullScreen(!win.isFullScreen());
    },
    reload: () => deps.getWindow()?.webContents.reload(),
    toggleDevTools: () => deps.getWindow()?.webContents.toggleDevTools(),
    zoom: (direction) => {
      const wc = deps.getWindow()?.webContents;
      if (!wc) return null;
      const next = direction === 'reset' ? 1 : Math.min(2, Math.max(0.6, wc.getZoomFactor() + (direction === 'in' ? 0.1 : -0.1)));
      wc.setZoomFactor(next);
      return wc.getZoomFactor();
    },
    edit: (command) => {
      // The renderer has no native menu on Windows/Linux, so the Edit menu drives WebContents directly.
      const wc = deps.getWindow()?.webContents;
      if (!wc) return;
      // Keep this explicit: a compromised client can still send arbitrary JSON at runtime.
      switch (command) {
        case 'undo':
          wc.undo();
          break;
        case 'redo':
          wc.redo();
          break;
        case 'cut':
          wc.cut();
          break;
        case 'copy':
          wc.copy();
          break;
        case 'paste':
          wc.paste();
          break;
        case 'selectAll':
          wc.selectAll();
          break;
      }
    }
  };
}

export function registerIpc(deps: IpcDeps, scripted?: ScriptedBotRunner): HandlerRegistry {
  const trustedDocument = (contents: BrowserWindow['webContents']) => {
    const frame = contents.mainFrame;
    return frame && !frame.detached && !!deps.localControlDocument && frame.url.split('#', 1)[0] === deps.localControlDocument;
  };
  const registry = createHandlerRegistry({
    vocsAccount: deps.vocsAccount,
    settings: deps.settings,
    secrets: deps.secrets,
    sessions: deps.sessions,
    terminals: deps.terminals,
    runtime: deps.runtime,
    analytics: deps.analytics,
    pullRequests: deps.pullRequests,
    search: deps.search,
    knowledge: deps.knowledge,
    intelligence: deps.intelligence,
    knowledgeUsage: deps.knowledgeUsage,
    revokeMemoryGrants: deps.revokeMemoryGrants,
    gitnexusIndexer: deps.gitnexusIndexer,
    appInstructions: deps.appInstructions,
    remote: deps.remote,
    control: deps.control,
    localControl: deps.localControl,
    desktopFocus: deps.desktopFocus,
    remoteMirror: deps.remoteMirror,
    analyticsSync: deps.analyticsSync,
    updater: deps.updater,
    processes: deps.processes,
    skillPack: deps.skillPack,
    log: deps.log,
    push: (channel, payload) => {
      pushToRenderer(deps.getWindow(), channel, payload);
      deps.broadcast?.(channel, payload);
    },
    desktop: desktopBridge(deps)
  }, scripted, (event) => {
    const window = deps.getWindow();
    if (window && !window.isDestroyed() && trustedDocument(window.webContents)) pushToRenderer(window, PUSH_CHANNELS.botsSessionEvent, event);
  });
  for (const channel of registry.channels()) ipcMain.handle(channel, (event, req: unknown) => {
    const intelligenceOwner = isIntelligenceOwnerRequest(channel, req);
    const subscriptionOwner = channel.startsWith('subscriptions:');
    const botsOwner = isBotsChannel(channel);
    if (botsOwner || channel.startsWith('sharedSkills:')) {
      const contents = deps.getWindow()?.webContents;
      const frame = event.senderFrame;
      if (!contents || event.sender !== contents || !frame || frame !== contents.mainFrame || !trustedDocument(contents)) {
        throw new Error(`${botsOwner ? 'Vocs Bots' : 'Shared skills'} requires the local desktop owner in the trusted desktop page.`);
      }
    }
    if (intelligenceOwner || subscriptionOwner || channel.startsWith('control:') || channel.startsWith('vocsAccount:') || channel.startsWith('housekeep:') || channel.startsWith('skillPack:') || channel === 'harness:login' || channel === 'fs:writeText' || channel === 'desktop:setFocus') {
      const contents = deps.getWindow()?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || subscriptionOwner && (!event.senderFrame || event.senderFrame.detached)) {
        if (intelligenceOwner) throw new Error('Intelligence settings and memory management require the local desktop owner.');
        if (channel.startsWith('vocsAccount:')) throw new Error('Vocs account sign-in requires the local desktop owner.');
        if (channel.startsWith('housekeep:')) throw new Error('Housekeep requires the local desktop owner.');
        if (channel.startsWith('skillPack:')) throw new Error('Playbook skill sync requires the local desktop owner.');
        if (channel === 'harness:login') throw new Error('Harness sign-in requires the local desktop owner.');
        if (subscriptionOwner) throw new Error('Subscription usage requires the local desktop owner.');
        if (channel === 'fs:writeText') throw new Error('Saving workspace text requires the local desktop owner.');
        if (channel === 'desktop:setFocus') throw new Error('Updating desktop focus requires the local desktop owner.');
        throw new Error('External control grants require the local desktop owner.');
      }
      const frame = event.senderFrame;
      if (channel.startsWith('control:local:') && (!deps.localControlDocument || !frame || frame.detached ||
        frame.url.split('#', 1)[0] !== deps.localControlDocument ||
        channel === 'control:local:enable' && contents.isLoadingMainFrame())) throw new Error('Local discovery requires the trusted desktop page.');
    }
    return registry.invoke(channel, req, 'desktop');
  });
  const keepAwake = deps.keepAwake;
  if (keepAwake) {
    const request = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]+$/), enabled: z.boolean().optional() });
    // Deliberately not registered in the transport shared with local web and paired devices.
    ipcMain.handle(KEEP_AWAKE_CHANNEL, (event, req: unknown) => {
      const contents = deps.getWindow()?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
        throw new Error('Keep computer awake requires the local desktop owner.');
      }
      const { id, enabled } = request.parse(req);
      const session = deps.sessions.get(id);
      if (!session || session.archived) throw new Error('Keep awake requires an ordinary, unarchived session.');
      return enabled === undefined ? keepAwake.enabled(id) : keepAwake.set(id, enabled, deps.sessions.list({ refreshGit: false }));
    });
  }
  return registry;
}
