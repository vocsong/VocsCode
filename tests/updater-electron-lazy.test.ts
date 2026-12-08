/**
 * electron-updater loads (and builds its platform updater) on the first update check, not at app
 * start. Listeners the update service registers up front must still see every event.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { AppUpdater } from 'electron-updater';
import { electronUpdaterFacade } from '../src/main/updater-electron';

function fakeUpdater() {
  const emitter = new EventEmitter();
  const updater = Object.assign(emitter, {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    logger: null as unknown,
    checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '9.9.9' } })),
    downloadUpdate: vi.fn(async () => ['file']),
    quitAndInstall: vi.fn()
  });
  return updater;
}

describe('electron updater facade', () => {
  it('does not load the updater until the first check, then wires listeners registered before it', async () => {
    const updater = fakeUpdater();
    const load = vi.fn(async () => updater as unknown as AppUpdater);
    const facade = electronUpdaterFacade(() => undefined, load);
    const available: string[] = [];
    const progress: number[] = [];
    facade.onAvailable((v) => available.push(v));
    facade.onProgress((p) => progress.push(p.percent));
    expect(load).not.toHaveBeenCalled();

    await expect(facade.checkForUpdates()).resolves.toEqual({ version: '9.9.9' });
    expect(load).toHaveBeenCalledTimes(1);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    expect(updater.logger).not.toBeNull();
    updater.emit('update-available', { version: '9.9.9' });
    updater.emit('download-progress', { percent: 42, bytesPerSecond: 1, transferred: 1, total: 2 });
    expect(available).toEqual(['9.9.9']);
    expect(progress).toEqual([42]);

    // Listeners added once the updater exists attach directly; the load is never repeated.
    const errors: string[] = [];
    facade.onError((m) => errors.push(m));
    updater.emit('error', new Error('feed down'));
    expect(errors).toEqual(['feed down']);
    await facade.downloadUpdate();
    facade.quitAndInstall();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reports a failed load as a failed check, and the next check loads again', async () => {
    const updater = fakeUpdater();
    let attempt = 0;
    const facade = electronUpdaterFacade(() => undefined, async () => {
      if (++attempt === 1) throw new Error('electron-updater missing');
      return updater as unknown as AppUpdater;
    });
    await expect(facade.checkForUpdates()).rejects.toThrow('electron-updater missing');
    await expect(facade.checkForUpdates()).resolves.toEqual({ version: '9.9.9' });
    expect(attempt).toBe(2);
  });
});
