/** Runs one setup step's action (install, sign in, providers, recheck) and keeps its progress honest. */
import { useRef, useState } from 'react';
import type { SetupAction } from '../../../../shared/setup-steps';
import { invoke, invokeErrorMessage } from '../../api';
import { useStore } from '../../store';

const message = (error: unknown) => invokeErrorMessage(error);

export interface SetupActionState {
  busy: SetupAction['kind'] | null;
  problem: string | null;
  notice: string | null;
  /** Installer output, kept for a failed or finished install. */
  log: string;
}

/**
 * `onSettled` runs after anything that can change readiness (an install, a recheck, a completed
 * Cursor sign-in) so the caller can reload its model catalog.
 */
export function useSetupAction(onSettled?: () => void) {
  const [state, setState] = useState<SetupActionState>({ busy: null, problem: null, notice: null, log: '' });
  const generation = useRef(0);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  const recheck = async () => {
    await useStore.getState().refreshAvailability();
    settled.current?.();
  };

  const run = async (action: SetupAction, options: { device?: boolean } = {}) => {
    if (state.busy) return;
    const request = ++generation.current;
    const current = () => request === generation.current;
    setState({ busy: action.kind, problem: null, notice: null, log: '' });
    try {
      if (action.kind === 'providers') {
        // The guide opens above New Session, so a drafted prompt survives adding a key.
        useStore.getState().openOnboarding('native');
      } else if (action.kind === 'recheck') {
        await recheck();
      } else if (action.kind === 'install') {
        const result = await invoke('harness:install', { id: action.id });
        if (!current()) return;
        if (!result.ok) {
          setState({ busy: null, problem: 'The install didn’t finish. Check the installer output below, fix what it reports, then try again.', notice: null, log: result.log });
          return;
        }
        // The app's own Pi SDK only takes effect when no Settings path overrides it.
        const settings = useStore.getState().settings;
        if (action.id === 'pi-sdk' && settings?.pi?.sdkPath?.trim()) {
          const updated = await invoke('settings:update', { pi: { ...settings.pi, sdkPath: '' } });
          useStore.setState({ settings: updated });
        }
        useStore.setState((s) => ({ modelCatalog: { ...s.modelCatalog, [action.id === 'pi-sdk' ? 'pi-sdk' : action.id]: undefined } }));
        await recheck();
        if (current()) setState({ busy: null, problem: null, notice: 'Installed. Checked again; models load as soon as they’re available.', log: result.log });
        return;
      } else {
        const id = action.id;
        const result = await invoke('harness:login', id === 'cursor' ? { harness: id } : { harness: id, ...(options.device ? { device: true } : {}) });
        if (!current()) return;
        if (!result.ok) {
          setState({ busy: null, problem: result.error ?? 'Sign-in couldn’t open. Check the install, then try again.', notice: null, log: '' });
          return;
        }
        if (id === 'cursor' && result.kind === 'completed') {
          useStore.setState((s) => ({ modelCatalog: { ...s.modelCatalog, cursor: undefined } }));
          await recheck();
          if (current()) setState({ busy: null, problem: null, notice: 'Signed in to Cursor.', log: '' });
          return;
        }
        setState({
          busy: null, problem: null, log: '',
          notice: id === 'pi'
            ? 'A Pi window opened. Type /login there, pick your provider and finish signing in, then choose Recheck here.'
            : 'A sign-in window opened. Finish signing in there, then choose Recheck here. Opening the window doesn’t sign you in by itself.'
        });
        return;
      }
      if (current()) setState({ busy: null, problem: null, notice: null, log: '' });
    } catch (error) {
      if (current()) setState({ busy: null, problem: message(error), notice: null, log: '' });
    }
  };

  return { ...state, run, recheck: () => run({ kind: 'recheck', label: 'Recheck' }) };
}
