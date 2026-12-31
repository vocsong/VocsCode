/**
 * Last startup phase: what happens when the app is asked to quit. Bots and routines are drained first,
 * then every service stops (../shutdown.ts), then incidents are written, and a held local branch update
 * runs as the very last step before the exit.
 */
import { withTimeout } from '../util/async';
import { describeError } from '../log';
import { runGracefulShutdown, type ShutdownTargets } from '../shutdown';
import type { BootContext } from './context';
import type { RemoteAndUpdates } from './remote-and-updates';
import type { SessionsAndBots } from './sessions-and-bots';

type ShutdownDeps = Pick<BootContext, 'log'> & Readonly<Required<Omit<ShutdownTargets, 'log' | 'capMs' | 'intelligenceGateway'>>> & {
  readonly app: Pick<Electron.App, 'on' | 'quit' | 'exit'>;
  readonly memoryGateway: ShutdownTargets['intelligenceGateway'];
  readonly botService: Pick<SessionsAndBots['botService'], 'close' | 'updateHeld'>;
  readonly routines: Pick<SessionsAndBots['routines'], 'stop'>;
  readonly guard: Pick<SessionsAndBots['guard'], 'letGo'>;
  readonly holdClose: () => boolean;
  readonly harnessUpdateScheduler: Pick<NonNullable<RemoteAndUpdates['harnessUpdateScheduler']>, 'stop'> | null;
  readonly disposeRoutineIpc: () => void;
  readonly incidentTimer: NodeJS.Timeout;
  readonly flushIncidents: (final: boolean) => Promise<void>;
  readonly isQuitting: () => boolean;
  readonly beginQuit: () => void;
};

export function installQuitHandlers({
  app, log, guard, holdClose, isQuitting, beginQuit, harnessUpdateScheduler, disposeRoutineIpc, incidentTimer, flushIncidents, botService, routines,
  localControl, keepAwake, updater, analyticsSync, remoteHost, sessions, analytics, terminals, search, memoryGateway, graphScheduler, graphify,
  passiveLearning, memoryStore, sqliteWorker, knowledgeUsage, registry, sharedGitnexus, processes, worktreeLifecycle, diagnostics
}: ShutdownDeps): void {
  app.on('window-all-closed', () => {
    // macOS convention: stay resident so the 'activate' dock handler can reopen a window.
    log('debug', 'all windows closed');
    if (process.platform === 'darwin') return;
    // The window is gone, so whoever closed it was asked, or had nothing to be asked about.
    guard.letGo();
    app.quit();
  });
  app.on('before-quit', (e) => {
    if (isQuitting()) return;
    if (holdClose()) {
      e.preventDefault();
      return;
    }
    beginQuit();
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
      intelligenceGateway: memoryGateway,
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
      log
    })).then(() => withTimeout(flushIncidents(true), 1000, 'Diagnostics shutdown')
      .catch(() => log('warn', 'Diagnostics drain timed out')))
      .then(() => withTimeout(botService.updateHeld(), 15_000, 'Local branch update').catch((error) => log('warn', describeError(error))))
      .then(() => app.exit(0));
  });
}
