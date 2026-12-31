import type { DesktopFocus, DoctorReport, UpdateState } from '../types';
import type { CloseChoice, CloseState } from '../closing';
import type { ProcessEndResult, ProcessList, ProcessTarget } from '../processes';

/** The app itself: info, updates, windows, focus, closing and the processes it started. Part of `IpcContract` in ../ipc.ts. */
export interface AppContract {
  'app:info': [void, { version: string; platform: string; userData: string; isPackaged: boolean }];
  'app:doctor': [void, DoctorReport];
  /** Local desktop owner only: saves a redacted diagnostics bundle via the native save dialog (never accepts a destination path). */
  'app:exportDiagnostics': [void, { path: string | null; bytes?: number }];
  'app:openExternal': [{ url: string }, void];
  'app:openPath': [{ path: string; sessionId: string }, void];
  /** Desktop only: shows a local file in the system file manager, even outside the session; never opens it. */
  'app:showInFolder': [{ path: string; sessionId: string }, { ok: boolean; error?: string }];
  'app:openInEditor': [{ path: string; sessionId: string; line?: number }, { ok: boolean; error?: string }];
  'app:openTerminal': [{ cwd: string }, { ok: boolean; error?: string }];
  'app:pickFolder': [{ defaultPath?: string }, { path: string | null }];
  /** Desktop user chooser only: no caller-selected path, model tool, or remote writer. */
  'app:notify': [{ title: string; body: string }, void];
  /** In-app auto-update (issue #198). Present only in packaged builds; other builds stay idle. */
  'update:state': [void, UpdateState];
  'update:check': [void, UpdateState];
  'update:download': [void, UpdateState];
  /** Restarts the app to install a downloaded update; runs the session drain first. */
  'update:install': [void, void];
  /** A renderer stall (long task, delayed input, timer drift) recorded in the main log. */
  'app:diag': [{ kind: 'longtask' | 'input-delay' | 'loop-lag' | 'resize-loop'; ms: number; detail?: string; count?: number; observers?: Record<string, number> }, void];
  /** A renderer exception (React render error or an uncaught error/rejection), recorded in the main log. */
  'app:rendererError': [{ message: string; stack?: string; source?: string }, void];

  'window:toggleFullScreen': [void, void];
  'window:reload': [void, void];
  'window:zoom': [{ direction: 'in' | 'out' | 'reset' }, { zoomFactor: number }];
  'window:edit': [{ command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' }, void];

  /** The renderer reports the session it is showing; local only, never on the remote surface. */
  'desktop:setFocus': [{ sessionId: string | null }, void];
  /** The sessions in the panes on screen; local-only, so main can tell whether a finished turn was seen. */
  'desktop:setVisible': [{ sessionIds: string[] }, void];
  /** The question before closing on running work, or that the app waits for it to end. Desktop owner only. */
  'closing:state': [void, CloseState | null];
  /** The window shows question `id`. */
  'closing:shown': [{ id: number }, void];
  'closing:answer': [{ id: number; choice: CloseChoice }, void];
  /** The session the desktop is on, and whether its window is foregrounded. */
  'desktop:focus': [void, DesktopFocus];

  /** Every process the app started, through any session, terminal or tool, as last sampled. Desktop only. */
  'processes:list': [void, ProcessList];
  /** Ends each target and its whole subtree; only processes in the tracked set can be named. Desktop only. */
  'processes:end': [{ targets: ProcessTarget[] }, ProcessEndResult];

  /** Open a local HTML file in the default browser, inside or outside the session folder. */
  'app:openLocalDocument': [{ sessionId: string; path: string }, void];
}
