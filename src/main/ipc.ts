/** Binds the transport-agnostic handler registry (handlers.ts) to Electron's ipcMain and pushes events to the renderer window. */
import { LAUNCH_MAC_COMPANION } from '../shared/mac-companion';
import { launchMacCompanion } from './mac-companion';
import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import { isBotsChannel } from '../shared/bots';
import { z } from 'zod';
import { isPrMergeChannel, PUSH_CHANNELS } from '../shared/ipc';
import { isIntelligenceOwnerRequest } from '../shared/intelligence';
import { KEEP_AWAKE_CHANNEL } from '../shared/keep-awake';
import type { KeepAwake } from './keep-awake';
import { tryVocsExplorer } from './file-manager';
import { createHandlerRegistry, type DesktopBridge, type HandlerDeps, type HandlerRegistry } from './handlers';
import type { AnalyticsStore } from './analytics';
import type { KnowledgeService } from './knowledge/service';
import type { IntelligenceService } from './intelligence/service';
import type { KnowledgeUsage } from './intelligence/usage';
import type { RuntimeResolver } from './runtime';
import type { SearchIndex } from './search';
import type { SecretStore } from './secrets';
import { pushSessionList } from './session-list-push';
import type { SessionManager } from './session-manager';
import type { SettingsStore } from './settings';
import type { TerminalManager } from './terminal';
import type { RemoteHost } from './remote/host';
import type { DesktopFocusTracker } from './desktop-focus';
import type { DiagnosticsLogger } from './diagnostics';
import type { UpdateService } from './updater';
import type { GitnexusIndexer } from './mcp';
import type { AppInstructions } from './app-instructions';
import type { ModelCatalogCache } from './model-catalog-cache';
import type { VocsAccountBroker } from './vocs-account';

/**
 * The frame half of desktop ownership: operations only the desktop window's main frame may send.
 * Returns the refusal message, or undefined when any renderer frame may call. The actor half is
 * `desktopOwnerRefusal` in handlers.ts; the two are classified separately on purpose and
 * tests/owner-gating-lockstep.test.ts keeps them in step. Shared Skills also requires the trusted
 * desktop document, not just the desktop main frame.
 */
const SHARED_SKILLS_OWNER_REFUSAL = 'Shared skills require the local desktop owner in the trusted desktop page.';

export function frameOwnerRefusal(channel: string, req: unknown): string | undefined {
  if (isPrMergeChannel(channel)) return 'PR merging requires the local desktop owner in the trusted desktop page.';
  if (isBotsChannel(channel)) return 'Vocs Bots requires the local desktop owner in the trusted desktop page.';
  if (channel.startsWith('sharedSkills:')) return SHARED_SKILLS_OWNER_REFUSAL;
  if (channel.startsWith('connectors:')) return 'Connector setup requires the local desktop owner.';
  if (isIntelligenceOwnerRequest(channel, req)) return 'Intelligence settings and memory management require the local desktop owner.';
  if (channel.startsWith('vocsAccount:')) return 'Vocs account sign-in requires the local desktop owner.';
  if (channel.startsWith('housekeep:')) return 'Housekeep requires the local desktop owner.';
  if (channel.startsWith('skillPack:')) return 'Playbook skill sync requires the local desktop owner.';
  if (channel === 'harness:login') return 'Harness sign-in requires the local desktop owner.';
  if (channel.startsWith('subscriptions:')) return 'Subscription usage requires the local desktop owner.';
  if (channel === 'fs:writeText') return 'Saving workspace text requires the local desktop owner.';
  if (channel === 'app:exportDiagnostics') return 'Exporting diagnostics requires the local desktop owner.';
  if (channel === 'desktop:setFocus' || channel === 'desktop:setVisible') return 'Updating desktop focus requires the local desktop owner.';
  if (channel.startsWith('closing:')) return 'Closing Vocs Code requires the local desktop owner.';
  if (channel === 'analytics:refreshPullRequests') return 'PR analytics refresh requires the local desktop owner.';
  if (channel === 'pi:firstPromptCommands') return 'Local Pi command discovery requires the local desktop owner.';
  if (channel.startsWith('control:')) return 'External control grants require the local desktop owner.';
  return undefined;
}

export interface IpcDeps {
  /** Vocs account broker built by index.ts with the OS vault; the registry builds a memory-only one otherwise. */
  vocsAccount?: VocsAccountBroker;
  settings: SettingsStore;
  secrets: SecretStore;
  sessions: SessionManager;
  bots?: HandlerDeps['bots'];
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
  /** The relay connection for MCP control and the analytics dashboard, wired in index.ts. */
  remote?: RemoteHost;
  control?: HandlerDeps['control'];
  localControl?: HandlerDeps['localControl'];
  /** Exact trusted renderer document for local-control, Vocs Bots and Shared Skills actions (fragment ignored). */
  localControlDocument?: string;
  /** Where the desktop window is looking; wired in index.ts. */
  desktopFocus?: DesktopFocusTracker;
  analyticsSync?: { sharingChanged(): Promise<unknown> };
  /** In-app auto-update (issue #198); present only in packaged builds. */
  updater?: UpdateService;
  /** Every process the app started (the Processes panel), wired in index.ts. */
  processes?: HandlerDeps['processes'];
  closing?: HandlerDeps['closing'];
  skillPack?: HandlerDeps['skillPack'];
  modelCatalog?: ModelCatalogCache;
  diagnostics?: DiagnosticsLogger;
  getWindow: () => BrowserWindow | null;
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

export function pushToRenderer(win: BrowserWindow | null, channel: string, payload: unknown): void {
  if (!win || win.isDestroyed()) return;
  if (channel === PUSH_CHANNELS.sessionsChanged && Array.isArray(payload)) {
    pushSessionList(win.webContents, payload);
    return;
  }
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
      if (!await tryVocsExplorer(p, 'open')) await shell.openPath(p);
    },
    showItemInFolder: async (p) => {
      if (!await tryVocsExplorer(p, 'select')) shell.showItemInFolder(p);
    },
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

export function registerIpc(deps: IpcDeps): HandlerRegistry {
  const trustedDocument = (contents: BrowserWindow['webContents']) => {
    const frame = contents.mainFrame;
    return frame && !frame.detached && !!deps.localControlDocument && frame.url.split('#', 1)[0] === deps.localControlDocument;
  };
  const registry = createHandlerRegistry({
    vocsAccount: deps.vocsAccount,
    settings: deps.settings,
    secrets: deps.secrets,
    sessions: deps.sessions,
    bots: deps.bots,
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
    analyticsSync: deps.analyticsSync,
    updater: deps.updater,
    processes: deps.processes,
    closing: deps.closing,
    skillPack: deps.skillPack,
    modelCatalog: deps.modelCatalog,
    diagnostics: deps.diagnostics,
    log: deps.log,
    push: (channel, payload) => pushToRenderer(deps.getWindow(), channel, payload),
    desktop: desktopBridge(deps)
  });
  for (const channel of registry.channels()) ipcMain.handle(channel, (event, req: unknown) => {
    const ownerRefusal = frameOwnerRefusal(channel, req);
    if (ownerRefusal) {
      const contents = deps.getWindow()?.webContents;
      const frame = event.senderFrame;
      const trustedPageOwner = channel.startsWith('connectors:') || isBotsChannel(channel) || isPrMergeChannel(channel) || channel.startsWith('sharedSkills:');
      const requiresAttachedFrame = trustedPageOwner || channel.startsWith('subscriptions:') || channel === 'app:exportDiagnostics';
      if (!contents || event.sender !== contents || frame !== contents.mainFrame || requiresAttachedFrame && (!frame || frame.detached)) {
        throw new Error(ownerRefusal);
      }
      if (trustedPageOwner && (!deps.localControlDocument || !frame || frame.detached || !trustedDocument(contents))) {
        throw new Error(ownerRefusal);
      }
      if (channel.startsWith('control:local:') && (!deps.localControlDocument || !frame || frame.detached ||
        frame.url.split('#', 1)[0] !== deps.localControlDocument ||
        channel === 'control:local:enable' && contents.isLoadingMainFrame())) throw new Error('Local discovery requires the trusted desktop page.');
    }
    return registry.invoke(channel, req, 'desktop');
  });
  const keepAwake = deps.keepAwake;
  if (keepAwake) {
    const request = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]+$/), enabled: z.boolean().optional() });
    // Deliberately not registered in the handler registry that agents can invoke.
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
  // Only the trusted local app can launch the separate companion. Never register this for agent or relay transports.
  ipcMain.handle(LAUNCH_MAC_COMPANION, (event) => {
    const win = deps.getWindow();
    const contents = win && !win.isDestroyed() ? win.webContents : undefined;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || !trustedDocument(contents)) {
      return { ok: false, error: 'Open Freefall from the local VocsCode window.' };
    }
    return launchMacCompanion();
  });
  return registry;
}
