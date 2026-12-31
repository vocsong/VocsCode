/** The IPC contract shared by main, preload and renderer. Single source of truth for channels, payloads and the exposed API shape. */
import type { BotsSnapshot } from './bots';
import type { AppSettings, DesktopFocus, HarnessId, HarnessUpdate, ModelInfo, PiRuntime, RemoteState, SessionEventEnvelope, SessionMeta, UpdateState } from './types';
import type { AgentState } from './agent';
import type { TerminalInfo } from './terminal';
import type { DictationLocalStatus } from './dictation';
import type { CloseState } from './closing';
import type { ProcessSummary } from './processes';
import type { AppContract } from './ipc/app';
import type { SessionsContract } from './ipc/sessions';
import type { GitFsContract } from './ipc/git-fs';
import type { BotsContract } from './ipc/bots';
import type { KnowledgeTerminalContract } from './ipc/knowledge-terminal';
import type { HarnessesSettingsContract } from './ipc/harnesses-settings';
import type { AccountRemoteContract } from './ipc/account-remote';

export type { WorkspaceFileResolution } from './ipc/git-fs';
export type { ClaudeAgentTypesInfo } from './ipc/sessions';

/** Text previews and their desktop Save action share this UTF-8 byte limit. */
export const FILE_PREVIEW_MAX_BYTES = 200_000;

/**
 * Request/response contract for ipcRenderer.invoke channels.
 * Each key is a channel; value is [request, response]. The channels live by topic in ./ipc/.
 */
export interface IpcContract
  extends AppContract,
    SessionsContract,
    GitFsContract,
    BotsContract,
    KnowledgeTerminalContract,
    HarnessesSettingsContract,
    AccountRemoteContract {}

export type IpcChannel = keyof IpcContract;

export function isPrMergeChannel(channel: string): boolean {
  return channel === 'git:mergeCard' || channel === 'git:mergePreview' || channel === 'git:mergePullRequest';
}

export type IpcRequest<K extends IpcChannel> = IpcContract[K][0];
export type IpcResponse<K extends IpcChannel> = IpcContract[K][1];

/** Push channels main -> renderer. */
export const PUSH_CHANNELS = {
  sessionEvent: 'push:sessionEvent',
  botsChanged: 'push:botsChanged',
  sessionsChanged: 'push:sessionsChanged',
  settingsChanged: 'push:settingsChanged',
  focusSession: 'push:focusSession',
  notificationSound: 'push:notificationSound',
  notificationBanner: 'push:notificationBanner',
  terminalData: 'push:terminalData',
  terminalsChanged: 'push:terminalsChanged',
  agentState: 'push:agentState',
  remoteState: 'push:remoteState',
  desktopFocus: 'push:desktopFocus',
  updateState: 'push:updateState',
  processSummary: 'push:processSummary',
  closing: 'push:closing',
  dictationStatus: 'push:dictationStatus',
  projectMemoryChanged: 'push:projectMemoryChanged',
  modelCatalogChanged: 'push:modelCatalogChanged',
  harnessUpdatesChanged: 'push:harnessUpdatesChanged',
  vocsAccountChanged: 'push:vocsAccountChanged',
} as const;

/** An array starts a fresh snapshot at revision zero. Deltas replace complete rows;
 * order, when present, is the entire surviving ID list, including new sessions. */
export interface SessionListDelta {
  revision: number;
  changed: SessionMeta[];
  order?: string[];
}

export type PushPayloads = {
  'push:sessionEvent': SessionEventEnvelope;
  'push:botsChanged': BotsSnapshot;
  'push:sessionsChanged': SessionMeta[] | SessionListDelta;
  'push:settingsChanged': AppSettings;
  'push:focusSession': { sessionId: string };
  /** Desktop-only live cue; no session or transcript content. */
  'push:notificationSound': Exclude<import('./notification-sounds').NotificationSound, 'off'>;
  'push:notificationBanner': import('./notification-banners').NotificationBannerPayload;
  /** Raw PTY output for one terminal; `seq` orders it against an attach snapshot. */
  'push:terminalData': { terminalId: string; seq: number; data: string };
  'push:terminalsChanged': TerminalInfo[];
  /** Vesta's whole transcript; the list is short, so state is replaced rather than patched. */
  'push:agentState': AgentState;
  'push:remoteState': RemoteState;
  /** Where the desktop's own window is looking. */
  'push:desktopFocus': DesktopFocus;
  'push:updateState': UpdateState;
  /** Tracked process counts for the Processes tab badge, sent with every background sample. */
  'push:processSummary': ProcessSummary;
  'push:closing': CloseState | null;
  /** Local dictation engine: download progress and server state. Desktop only. */
  'push:dictationStatus': DictationLocalStatus;
  /** Desktop-only invalidation after a passive capture; carries no memory content. */
  'push:projectMemoryChanged': { sessionId: string };
  /** Refreshed model catalog pushed after background SWR revalidation or explicit refresh. */
  'push:modelCatalogChanged': { harness: HarnessId; piRuntime?: PiRuntime; models: ModelInfo[] };
  /** Latest installed-vs-published CLI update map from background or manual checks. */
  'push:harnessUpdatesChanged': Partial<Record<HarnessId, HarnessUpdate>>;
  /** Desktop-only: the Vocs account or a Hub connection changed. Carries nothing; `vocsAccount:get` says what. */
  'push:vocsAccountChanged': null;
};

export type PushChannel = keyof PushPayloads;

/** The renderer bridge to its host process; the preload script binds it to Electron IPC. */
export interface Transport {
  invoke<K extends IpcChannel>(channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>>;
  on<K extends PushChannel>(channel: K, listener: (payload: PushPayloads[K]) => void): () => void;
  platform: string;
  /** Whether this transport can serve a channel. Absent means everything is allowed (desktop IPC). */
  can?<K extends IpcChannel>(channel: K): boolean;
}

/** The API exposed on window.harness by the preload script — the shared Transport shape. */
export type VocsCodeApi = Transport;
