import { create } from 'zustand';
import type { BotError, BotPreviewStatus, BotResult } from '../../shared/bots';
import type { IpcChannel, IpcRequest } from '../../shared/ipc';
import { canInvoke, invoke } from './api';
import { useStore } from './store';

type BotChannel = Extract<IpcChannel, `bots:${string}`>;

export function canUseBots(): boolean {
  const bridge = window.harness;
  // Remote shells can expose otherwise familiar platform labels. A policy-bound bridge is not desktop IPC.
  return !!bridge && bridge.platform !== 'browser' && !bridge.can && canInvoke('bots:status');
}

interface PreviewState {
  status: BotPreviewStatus | null;
  busy: boolean;
}

export const useBotsPreview = create<PreviewState>(() => ({ status: null, busy: false }));

const unavailable: BotError = { code: 'store_unavailable', message: 'Could not read Vocs Bots preview state.' };

export class BotsFault extends Error {
  constructor(readonly detail: BotError) { super(detail.message); }
}

export function unwrapBot<T>(result: BotResult<T>): T {
  if (result.ok) return result.value;
  throw new BotsFault(result.error);
}

function setPreviewStatus(status: BotPreviewStatus) {
  if (useBotsPreview.getState().status?.enabled) {
    if (status.error?.code === 'store_unavailable') {
      useStore.getState().toast('Vocs Bots preview is off because the bot store is unavailable. Check access to the bot store, then select Check preview status in Settings → General.', 'error');
    } else if (status.error?.code === 'unsupported_schema') {
      useStore.getState().toast('Vocs Bots preview is off because the bot store version is not supported. Use a compatible version of Vocs Code before retrying.', 'error');
    }
  }
  useBotsPreview.setState({ status: status.error ? { ...status, enabled: false } : status });
}

export async function updateBotsPreview(enabled?: boolean) {
  if (!canUseBots() || useBotsPreview.getState().busy) return;
  useBotsPreview.setState({ busy: true });
  try {
    const status = enabled === undefined ? await invoke('bots:status', undefined)
      : unwrapBot(await invoke('bots:setPreview', { enabled }));
    setPreviewStatus(status);
  } catch (error) {
    setPreviewStatus({ enabled: false, error: error instanceof BotsFault ? error.detail : unavailable });
  } finally {
    useBotsPreview.setState({ busy: false });
  }
}

export function invokeBot<K extends Exclude<BotChannel, 'bots:status' | 'bots:setPreview'>>(channel: K, request: IpcRequest<K>) {
  if (!canUseBots() || !useBotsPreview.getState().status?.enabled) throw new BotsFault({ code: 'preview_off', message: 'Vocs Bots preview is off.' });
  return invoke(channel, request);
}

export function invalidateBotsPreview(error: unknown) {
  if (!(error instanceof BotsFault)) return;
  if (error.detail.code === 'preview_off') useBotsPreview.setState({ status: { enabled: false } });
  else if (error.detail.code === 'store_unavailable' || error.detail.code === 'unsupported_schema') {
    setPreviewStatus({ enabled: false, error: error.detail });
  }
}

export function useBotsEnabled(): boolean {
  return useBotsPreview((s) => s.status?.enabled === true) && canUseBots();
}
