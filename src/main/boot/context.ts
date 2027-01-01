/** What every startup phase is handed. Phases take Electron itself as a dependency, so only the shell modules load it. */
import type { DiagnosticsLogger } from '../diagnostics';
import type { LagRecorder } from '../lag-record';
import type { Logger } from '../log';

export type ElectronModule = typeof Electron.CrossProcessExports;

export interface BootContext {
  readonly userData: string;
  readonly log: Logger;
  readonly diagnostics: DiagnosticsLogger;
  readonly lagRecorder: LagRecorder;
  readonly currentWindow: () => Electron.BrowserWindow | null;
  /** Sends to the main window, when there is one. */
  readonly pushAll: (channel: string, payload: unknown) => void;
}
