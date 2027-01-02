/** Startup phase 4: app updates, external control, the relay connection, the IPC registry and harness updates. */
import { PUSH_CHANNELS } from '../../shared/ipc';
import { hasOngoingWork } from '../../shared/ongoing';
import { registerIpc } from '../ipc';
import { SkillPackService } from '../skill-pack';
import { HarnessUpdateScheduler, harnessesUsingPackage, modelRefreshTargets } from '../harness-update-scheduler';
import { describeError } from '../log';
import type { RuntimeResolver } from '../runtime';
import { createVocsAccount, vocsAccountRealm } from '../vocs-account';
import { UpdateService } from '../updater';
import { electronUpdaterFacade } from '../updater-electron';
import { RemoteHost } from '../remote/host';
import { ControlJournal } from '../control/journal';
import { LocalControl } from '../control/local';
import { ControlService } from '../control/service';
import { windowsLocalPipe } from '../control/windows-pipe';
import type { ControlResourceGuard } from '../control/workspace';
import { AnalyticsSync } from '../remote/analytics-sync';
import { PullRequestService } from '../pull-requests';
import { retireLegacyRemoteState } from '../remote/legacy-cleanup';
import type { VocsHubBroker } from '../vocs-hub';
import type { BootContext, ElectronModule } from './context';
import type { IntelligenceServices } from './intelligence';
import type { SessionsAndBots } from './sessions-and-bots';
import type { DerivedStores, Stores } from './storage';

type RemoteAndUpdatesDeps = BootContext & Stores & Pick<DerivedStores, 'projects' | 'appInstructions' | 'analytics' | 'search'> &
  Pick<IntelligenceServices, 'gitnexusIndexer' | 'knowledge' | 'knowledgeUsage' | 'intelligenceCore' | 'memoryGateway'> &
  Pick<SessionsAndBots, 'sessions' | 'keepAwake' | 'modelCatalog' | 'botService' | 'guard' | 'desktopFocus' | 'processes' | 'terminals' | 'onSessionsChanged'> & {
    readonly electron: Pick<ElectronModule, 'app' | 'net' | 'shell'>;
    readonly e2eQuiet: boolean;
    readonly runtime: RuntimeResolver;
    readonly vocsHub: VocsHubBroker;
    readonly vocsAccountChanged: () => void;
    readonly localControlDocument: string | undefined;
  };
export type RemoteAndUpdates = Readonly<Awaited<ReturnType<typeof startRemoteAndUpdates>>>;

export async function startRemoteAndUpdates({
  userData, log, diagnostics, lagRecorder, currentWindow, pushAll, settings, secrets, projects, appInstructions, analytics, search,
  gitnexusIndexer, knowledge, knowledgeUsage, intelligenceCore, memoryGateway,
  sessions, keepAwake, modelCatalog, botService, guard, desktopFocus, processes, terminals, onSessionsChanged,
  electron: { app, net, shell }, e2eQuiet, runtime, vocsHub, vocsAccountChanged, localControlDocument
}: RemoteAndUpdatesDeps) {
  // In-app auto-update (issue #198): packaged builds only — never in dev, and opt-out for e2e runs.
  // The startup check is deferred a beat so the first paint and git reads do not share its network.
  let updater: UpdateService | null = null;
  if (app.isPackaged && !process.env.VOCS_CODE_UPDATER_DISABLE) {
    const facade = electronUpdaterFacade(log);
    updater = new UpdateService({
      // Installing an update already asked.
      facade: { ...facade, quitAndInstall: () => { guard.letPass(60_000); facade.quitAndInstall(); } },
      isPackaged: true,
      isAnySessionLive: () => !!sessions.list().some((s) => s.status === 'starting' || s.status === 'running' || s.status === 'awaiting' || hasOngoingWork(s)),
      push: (state) => pushAll(PUSH_CHANNELS.updateState, state),
      log
    });
    onSessionsChanged(() => updater?.notifySessionsChanged());
    updater.startChecking();
    log('info', 'in-app updates enabled (GitHub Releases)');
  } else {
    log('debug', 'in-app updates disabled: unpackaged build' + (process.env.VOCS_CODE_UPDATER_DISABLE ? ' or VOCS_CODE_UPDATER_DISABLE' : ''));
  }

  // The control resource guard needs the registry lazily, since registerIpc consumes the control
  // service and the relay host.
  let registryRef: import('../handlers').HandlerRegistry | null = null;
  const controlJournal = new ControlJournal(userData);
  const controlJournalReady = controlJournal.load().catch(() => log('warn', 'External control journal unavailable; automation is disabled.'));
  const guardControlResource: ControlResourceGuard = async (resource) => {
    if (!registryRef?.assertControlResource) throw new Error('Control resource guard is unavailable.');
    await registryRef.assertControlResource(resource);
  };
  const control = new ControlService({
    journal: controlJournal, sessions, settings: () => settings.get(), guard: guardControlResource,
  });
  const localControl = new LocalControl({
    supported: process.platform === 'win32', userData, roots: () => settings.get().folders,
    sessions, guard: guardControlResource,
    open: windowsLocalPipe(runtime.resource('control', 'windows-pipe.ps1')),
  });
  let analyticsSync: AnalyticsSync | null = null;
  // The relay connection (docs/CONTROL-MCP.md): external MCP controllers reach this computer over it
  // and the analytics dashboard receives snapshots through it.
  const remoteHost: RemoteHost = new RemoteHost({
    control,
    secrets: { get: (key) => secrets.get(key), set: (key, value) => secrets.set(key, value) },
    pushState: () => pushAll(PUSH_CHANNELS.remoteState, remoteHost.state()),
    log,
    onOnline: () => { analyticsSync?.connected(); botService.desktopCompute?.resumeRelay(); }
  });
  if (!app.isPackaged && process.env.VOCS_CODE_COMPUTE_RELAY === '1') {
    botService.attachComputeRelay = async compute => {
      await compute.attachRelay(remoteHost, url => shell.openExternal(url));
      if (remoteHost.state().status === 'online') compute.resumeRelay();
    };
  }
  // What the retired paired-browser access left on this computer: local cleanup only, before the
  // deferred relay resume, so a computer whose connection is off stays off.
  await retireLegacyRemoteState({ secrets, host: remoteHost, userData, log });

  // Seeded analytics runs must not contact GitHub or overwrite their cached PRs.
  const pullRequests = process.env.VOCS_CODE_PR_ANALYTICS_DISABLE === '1' ? undefined : new PullRequestService({
    store: analytics,
    projectFolders: () => [...settings.get().folders, ...projects.projectRoots()],
    changed: () => pushAll(PUSH_CHANNELS.sessionsChanged, sessions.list()),
    log
  });

  // The code.vocs.io dashboard (docs/WEB-DASHBOARD.md): a connected computer uploads its analytics
  // snapshot unless sharing is off. Nothing is sent while remote access is off or unregistered.
  analyticsSync = new AnalyticsSync({
    snapshot: () => analytics.snapshotAsync({ appVersion: app.getVersion(), platform: `${process.platform} ${process.arch}` }),
    request: (requestPath, init) => remoteHost.analyticsRequest(requestPath, init),
    sharing: () => settings.get().remote?.shareAnalytics !== false,
    onHeartbeat: () => { void pullRequests?.refresh(); },
    log
  });
  onSessionsChanged(() => analyticsSync?.notify());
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
    localControlDocument,
    desktopFocus,
    analyticsSync,
    updater: updater ?? undefined,
    processes,
    closing: guard,
    skillPack,
    modelCatalog,
    diagnostics,
    lagRecorder,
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
      availability: () => registry.invoke('harness:availability', { refresh: false }, 'desktop') as Promise<Partial<Record<import('../../shared/types').HarnessId, import('../../shared/types').HarnessAvailability>>>,
      install: (id) => registry.invoke('harness:install', { id }, 'desktop') as Promise<{ ok: boolean; log: string }>,
      autoUpdateEnabled: () => settings.get().autoUpdateManagedHarnesses === true,
      hasActiveSession: (pkg) => sessions.hasLiveHarness(harnessesUsingPackage(pkg)),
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
  return { updater, localControl, controlJournalReady, remoteHost, pullRequests, analyticsSync, vocsAccount, registry, harnessUpdateScheduler };
}
