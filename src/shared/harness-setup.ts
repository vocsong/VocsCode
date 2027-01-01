/** First-run terminology and read-only setup results. No credentials cross this boundary. */
import { HARNESS_BY_ID } from './harness-meta';
import type { HarnessAvailability, HarnessId, InstallableHarnessId, LoginHarnessId } from './types';

export type { InstallableHarnessId, LoginHarnessId };
export type NpmHarnessId = Exclude<InstallableHarnessId, 'freehand'>;
export type CliLoginHarnessId = Exclude<LoginHarnessId, 'cursor'>;
export type HarnessLoginResult = { ok: true; kind?: 'completed'; error?: never } | { ok: false; error?: string };
export const ANTIGRAVITY_INSTALL_URL = 'https://antigravity.google/docs/getting-started?tab=cli';
export const VOCS_HARNESS_INSTALL_URL = 'https://github.com/vocsong/vocs-harness#quick-start';
export const ANTIGRAVITY_MIN_VERSION = '1.5.12';

export interface SetupRequirement {
  id: 'sdk' | 'node' | 'npm' | 'git' | 'runtime';
  name: string;
  available: boolean;
  detail: string;
  url?: string;
}
export interface ProviderAccess {
  id: string;
  source: 'stored' | 'environment' | 'local' | 'none';
}
export interface HarnessSetupStatus {
  harness: HarnessId;
  availability: HarnessAvailability;
  requirements: SetupRequirement[];
  providers: ProviderAccess[];
  /** Installation repairs a missing CLI, not a missing SDK or a pinned runtime selection. */
  installId?: InstallableHarnessId;
  canInstall: boolean;
  installReason?: string;
  loginId?: LoginHarnessId;
  /** Codex also receives configured app/environment API keys; CLI status alone cannot prove billing. */
  apiCredentialsMayOverrideLogin?: boolean;
}

/** The npm-distributed CLI behind a harness, which the app can also check for updates. Codex and Codex Exec share one. */
export function npmInstallId(harness: HarnessId): NpmHarnessId | undefined {
  const id = HARNESS_BY_ID[harness]?.installId;
  return id === 'freehand' ? undefined : id;
}

/** A runnable binary and an unknown login must never be presented as a ready account. */
export function harnessStatus(harness: HarnessId, status?: HarnessAvailability): { label: string; tone: 'neutral' | 'green' | 'amber' | 'red' } {
  if (harness === 'native') return { label: 'Retired', tone: 'neutral' };
  if (!status) return { label: 'Checking…', tone: 'neutral' };
  if (!status.available) return { label: 'Setup needed', tone: 'red' };
  if (status.authenticated === true && status.authMethod === 'sdk-account') return { label: 'Cursor SDK sign-in detected', tone: 'green' };
  if (status.authenticated === true) return { label: status.authMethod === 'subscription' ? 'Subscription sign-in detected' : status.authMethod === 'api-key' ? 'API credentials configured' : 'Credentials detected', tone: 'green' };
  if (status.authenticated === false) return { label: 'Sign-in needed', tone: 'amber' };
  return { label: 'Sign-in not verified', tone: 'amber' };
}
