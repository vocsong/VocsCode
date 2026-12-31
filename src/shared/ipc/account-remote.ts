import type { VocsAccountSignInRequest, VocsAccountState, VocsHubConnectionRequest } from '../vocs-account';
import type { ControlGrantInput, ControlOwnerState } from '../control';
import type { LocalControlOwnerState } from '../local-control';
import type { PullRequestRefreshStatus } from '../analytics/pull-requests';
import type { AnalyticsSummary, RemoteConfig, RemoteDeviceInfo, RemoteState } from '../types';
import type { ExecutionRecord } from '../analytics/records';

/** The Vocs account, the relay connection, external control and analytics. Part of `IpcContract` in ../ipc.ts. */
export interface AccountRemoteContract {
  /** Local desktop owner only; no tokens, URLs or client configuration accepted. */
  'vocsAccount:get': [void, VocsAccountState];
  'vocsAccount:signIn': [VocsAccountSignInRequest | void, VocsAccountState];
  'vocsAccount:cancel': [void, VocsAccountState];
  'vocsAccount:signOut': [void, VocsAccountState];
  'vocsAccount:refresh': [void, VocsAccountState];
  /** Hub connections: the connection id only; main takes resource, issuer and scopes from its own
   *  verified catalog. Connect resolves when the browser flow ends. */
  'vocsAccount:hubConnect': [VocsHubConnectionRequest, VocsAccountState];
  'vocsAccount:hubCancel': [VocsHubConnectionRequest, VocsAccountState];
  'vocsAccount:hubDisconnect': [VocsHubConnectionRequest, VocsAccountState];

  'analytics:summary': [{ days?: number } | void, AnalyticsSummary];
  'analytics:refreshPullRequests': [void, PullRequestRefreshStatus];
  /** Representative executions for a drill-down: by id, by failure signature or by session; redacted at ingest. */
  'analytics:executions': [{ ids?: string[]; signature?: string; sessionId?: string; days?: number; limit?: number }, ExecutionRecord[]];

  /** The relay connection (docs/CONTROL-MCP.md, docs/WEB-DASHBOARD.md). The device credential lives
   *  in the secret store. `relayUrl` is the relay this desktop uses (code.vocs.io unless
   *  VOCS_CODE_RELAY_URL is set); `registered` means this computer has its own relay credential. */
  'remote:get': [void, { config: RemoteConfig; state: RemoteState; devices: RemoteDeviceInfo[]; relayUrl: string; registered: boolean; signInAvailable: boolean }];
  /** Connect with Vocs: opens the relay's page in the browser to add this computer, or reconnects
   *  a computer that is already registered. */
  'remote:signIn': [void, RemoteState];
  'remote:disable': [void, RemoteState];
  'remote:revoke': [{ deviceId: string }, void];
  /** Kill switch: revoke every other device of the account. */
  'remote:revokeAll': [void, RemoteState];
  /** Analytics sharing for the code.vocs.io dashboard: on by default; off deletes the relay copy. */
  'remote:setShareAnalytics': [{ share: boolean }, RemoteState];
  /** Local desktop owner only: never in the agent invocation origin. */
  'control:get': [void, ControlOwnerState];
  'control:enable': [{ enabled: boolean }, ControlOwnerState];
  'control:grant': [ControlGrantInput, ControlOwnerState];
  'control:revoke': [{ grantId: string }, ControlOwnerState];
  'control:local:get': [void, LocalControlOwnerState];
  'control:local:enable': [{ projectIds: string[] }, LocalControlOwnerState];
  'control:local:disable': [void, LocalControlOwnerState];
}
