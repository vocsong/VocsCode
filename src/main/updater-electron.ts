/** The electron-updater side of the update service: adapts autoUpdater's events and calls to the
 *  UpdaterFacade interface, keeping src/main/updater.ts free of electron imports (and unit-testable).
 *  GitHub Releases is the feed; `app-update.yml` written by electron-builder points at it. */
import type { AppUpdater, UpdateInfo } from 'electron-updater';
import type { UpdateProgress } from '../shared/types';
import type { UpdaterFacade } from './updater';
import type { Logger } from './log';
import { lazyModule } from './util/lazy-module';

// electron-updater is CommonJS; the named export must be picked off the default import, and
// reading it constructs the platform updater. Both wait until the first check (seconds after
// launch) instead of costing every start.
const autoUpdaterModule = lazyModule(() => import('electron-updater').then((m) => m.default.autoUpdater));

export function electronUpdaterFacade(log: Logger, load: () => Promise<AppUpdater> = autoUpdaterModule): UpdaterFacade {
  let updater: AppUpdater | undefined;
  let loading: Promise<AppUpdater> | undefined;
  // Listeners the service registers up front; attached the moment the updater exists.
  const listeners: Array<(u: AppUpdater) => void> = [];
  const ready = (): Promise<AppUpdater> =>
    (loading ??= load().then((u) => {
      // UpdateService starts the download so it can track progress and timeouts. Keep the
      // library's install-on-quit behavior for downloaded updates.
      u.autoDownload = false;
      u.autoInstallOnAppQuit = true;
      u.logger = {
        info: (m) => log('debug', `[updater] ${String(m)}`),
        warn: (m) => log('warn', `[updater] ${String(m)}`),
        error: (m) => log('warn', `[updater] ${String(m)}`),
        debug: (m) => log('debug', `[updater] ${String(m)}`)
      };
      for (const attach of listeners.splice(0)) attach(u);
      updater = u;
      return u;
    }, (error: unknown) => {
      // The next check tries the load again, as a fresh start would have.
      loading = undefined;
      throw error;
    }));
  const on = (attach: (u: AppUpdater) => void): void => {
    if (updater) attach(updater);
    else listeners.push(attach);
  };
  const versionOf = (info: UpdateInfo): string => info.version;
  return {
    checkForUpdates: () =>
      ready().then((u) => u.checkForUpdates()).then((r) => (r ? { version: versionOf(r.updateInfo) } : null)),
    downloadUpdate: () =>
      ready().then((u) =>
        new Promise<void>((resolve, reject) => {
          const p = u.downloadUpdate();
          if (!p) {
            reject(new Error('no update available to download'));
            return;
          }
          p.then(() => resolve(), reject);
        })),
    // Only reachable after a download, so the updater already exists.
    quitAndInstall: () => {
      if (updater) updater.quitAndInstall(false, true);
      else void ready().then((u) => u.quitAndInstall(false, true));
    },
    onChecking: (cb) => on((u) => u.on('checking-for-update', () => cb())),
    onAvailable: (cb) => on((u) => u.on('update-available', (info) => cb(versionOf(info as UpdateInfo)))),
    onNotAvailable: (cb) => on((u) => u.on('update-not-available', () => cb())),
    onProgress: (cb) =>
      on((u) =>
        u.on('download-progress', (p) =>
          cb({
            percent: p.percent,
            bytesPerSecond: p.bytesPerSecond,
            transferred: p.transferred,
            total: p.total
          } satisfies UpdateProgress)
        )),
    onDownloaded: (cb) =>
      on((u) =>
        u.on('update-downloaded', (info) => {
          cb(versionOf(info as UpdateInfo));
        })),
    onError: (cb) => on((u) => u.on('error', (e) => cb(e instanceof Error ? e.message : String(e))))
  };
}
