/** contextBridge surface: exposes the typed harness API to the sandboxed renderer as window.harness,
 *  the shared Transport bound to Electron IPC. */
import { contextBridge, ipcRenderer } from 'electron';
import { KEEP_AWAKE_CHANNEL, type KeepAwakeBridge } from '../shared/keep-awake';
import { ROUTINES_CHANGED, ROUTINES_CHANNEL, type RoutinesBridge, type RoutineSummary } from '../shared/routines';
import { LAUNCH_MAC_COMPANION, type CompanionLaunch } from '../shared/mac-companion';
import type { Transport } from '../shared/transport';

const api: Transport = {
  invoke: (channel, request) => ipcRenderer.invoke(channel, request),
  on: (channel, listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, payload: unknown) => listener(payload as never);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  platform: process.platform
};

contextBridge.exposeInMainWorld('harness', api);

const keepAwake: KeepAwakeBridge = { preference: (request) => ipcRenderer.invoke(KEEP_AWAKE_CHANNEL, request) };
contextBridge.exposeInMainWorld('keepAwake', keepAwake);

const routines: RoutinesBridge = {
  list: (sessionId) => ipcRenderer.invoke(ROUTINES_CHANNEL, { action: 'list', sessionId }),
  listAll: () => ipcRenderer.invoke(ROUTINES_CHANNEL, { action: 'listAll' }),
  pause: (sessionId, id) => ipcRenderer.invoke(ROUTINES_CHANNEL, { action: 'pause', sessionId, id }),
  resume: (sessionId, id) => ipcRenderer.invoke(ROUTINES_CHANNEL, { action: 'resume', sessionId, id }),
  remove: (sessionId, id) => ipcRenderer.invoke(ROUTINES_CHANNEL, { action: 'remove', sessionId, id }),
  onChanged: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, summaries: RoutineSummary[]) => listener(summaries);
    ipcRenderer.on(ROUTINES_CHANGED, wrapped);
    return () => ipcRenderer.removeListener(ROUTINES_CHANGED, wrapped);
  }
};
contextBridge.exposeInMainWorld('routines', routines);

if (process.platform === 'darwin') {
  contextBridge.exposeInMainWorld('vocsMacControl', { launch: (): Promise<CompanionLaunch> => ipcRenderer.invoke(LAUNCH_MAC_COMPANION) });
}
