/** Lightweight terminal actions kept separate from xterm.js so eager views never bundle xterm. */
import type { ShellKind, TerminalInfo } from '../../../shared/terminal';
import { invoke } from '../api';
import { useStore } from '../store';

/** Opens a terminal for the session, selects it and shows the Terminal tab; errors surface as a toast. */
export async function createTerminal(sessionId: string, shell?: ShellKind): Promise<TerminalInfo | null> {
  const st = useStore.getState();
  try {
    const info = await invoke('terminal:create', { sessionId, shell });
    st.setActiveTerminal(sessionId, info.id);
    st.setPanelTab('terminal');
    st.focusTerminal();
    return info;
  } catch (e) {
    st.toast(`Could not open a terminal: ${String((e as Error).message ?? e)}`, 'error');
    return null;
  }
}

/**
 * Runs a command in the session's shell: switches to the Terminal tab, reuses the active tab or
 * opens one, and types the command in. Used by `!cmd` drafts and the guided Git setup.
 */
export async function runInTerminal(sessionId: string, command: string): Promise<void> {
  const st = useStore.getState();
  const mine = st.terminals.filter((t) => t.sessionId === sessionId);
  const active = st.activeTerminal[sessionId];
  let terminalId = mine.some((t) => t.id === active) ? active : mine[mine.length - 1]?.id;
  if (terminalId) {
    st.setActiveTerminal(sessionId, terminalId);
    st.setPanelTab('terminal');
    st.focusTerminal();
  } else {
    const info = await createTerminal(sessionId); // opens the tab and toasts on failure
    if (!info) return;
    terminalId = info.id;
  }
  try {
    await invoke('terminal:input', { terminalId, data: command.replace(/\r?\n/g, '\r') + '\r' });
  } catch (e) {
    st.toast(`Could not run the command: ${String((e as Error).message ?? e)}`, 'error');
  }
}
