/**
 * One plain-language readiness model for every harness choice New Session offers: Install → Sign in →
 * Models, each with at most one next action. New Session's checklist, its cards and Settings →
 * Harnesses all read this, so they cannot disagree. Read-only: no credentials cross this boundary.
 */
import type { HarnessAvailability, HarnessId } from './types';
import { HARNESS_BY_ID } from './harness-meta';
import { INSTALL_HARNESS, LOGIN_HARNESS, type InstallableHarnessId, type LoginHarnessId } from './harness-setup';

export type StepState = 'done' | 'todo' | 'unknown' | 'checking';
export type SetupAction =
  | { kind: 'install'; id: InstallableHarnessId | 'pi-sdk'; label: string }
  | { kind: 'login'; id: LoginHarnessId; label: string }
  | { kind: 'providers'; label: string }
  | { kind: 'recheck'; label: string };
export interface SetupStep { id: 'install' | 'signin' | 'models'; title: string; state: StepState; detail: string; action?: SetupAction }
export interface SetupReadiness {
  steps: SetupStep[];
  /** Short card/row label; never "Ready" while sign-in is unconfirmed. */
  summary: string;
  tone: 'green' | 'amber' | 'red' | 'neutral';
  /** The first step that needs the user; absent when nothing is actionable. */
  next?: SetupStep;
}
export interface CatalogState { loading: boolean; count: number; error?: string }

export const LOGIN_LABELS: Record<LoginHarnessId, string> = {
  claude: 'Sign in with Claude', codex: 'Sign in with ChatGPT', pi: 'Sign in to a provider', antigravity: 'Sign in with Google', cursor: 'Sign in with Cursor'
};

const SOURCE_TEXT = { settings: 'the path in Settings', 'app-runtime': 'installed by Vocs Code', pi: 'from your Pi installation' } as const;

function installStep(harness: HarnessId, name: string, sdk: boolean, av: HarnessAvailability | undefined): SetupStep {
  const base = { id: 'install' as const, title: 'Install' };
  if (!av) return { ...base, state: 'checking', detail: 'Checking this computer…' };
  if (sdk) {
    const s = av.piSdk;
    if (!s) return { ...base, state: 'checking', detail: 'Checking for the Pi SDK…' };
    if (s.compatible) return { ...base, state: 'done', detail: `Pi SDK ${s.version ?? s.required}, ${s.source ? SOURCE_TEXT[s.source] : 'installed'}` };
    const install = { kind: 'install' as const, id: 'pi-sdk' as const, label: `Install Pi SDK ${s.required}` };
    const detail = s.source === 'settings'
      ? `The Pi SDK path in Settings ${s.version ? `is version ${s.version}` : 'isn’t a Pi SDK install'}; this mode needs ${s.required}. Installing switches to Vocs Code’s own copy and clears that path.`
      : s.source === 'pi'
        ? `Your Pi is ${s.version ?? 'a version this mode can’t use'}; Pi SDK mode needs ${s.required}. Vocs Code installs it in its own folder, so your Pi CLI stays as it is.`
        : `Pi SDK mode needs Pi ${s.required}. Vocs Code installs it in its own folder.`;
    return { ...base, state: 'todo', detail, action: install };
  }
  if (av.available) return { ...base, state: 'done', detail: av.source === 'bundled' ? 'Included with Vocs Code' : `Installed${av.version ? ` · ${av.version}` : ''}` };
  const id = INSTALL_HARNESS[harness];
  return { ...base, state: 'todo', detail: av.detail || `${name} isn’t installed on this computer.`, ...(id ? { action: { kind: 'install', id, label: id === 'dsh' ? 'Install DeepSeek Harness' : `Install ${name}` } } : {}) };
}

function signinStep(harness: HarnessId, av: HarnessAvailability | undefined, install: SetupStep, catalog: CatalogState | undefined): SetupStep {
  const base = { id: 'signin' as const, title: 'Sign in' };
  if (harness === 'native') {
    if (!catalog || catalog.loading) return { ...base, title: 'Connect', state: catalog ? 'checking' : 'unknown', detail: 'Uses API keys or a local server from Providers & keys' };
    return catalog.count > 0 && !catalog.error
      ? { ...base, title: 'Connect', state: 'done', detail: 'Uses your API keys or local server' }
      : { ...base, title: 'Connect', state: 'todo', detail: 'Add an API key or a local model server.', action: { kind: 'providers', label: 'Add an API key' } };
  }
  if (!av || install.state === 'checking') return { ...base, state: 'checking', detail: 'Waiting for the install check' };
  const login = LOGIN_HARNESS[harness];
  if (av.authenticated === true) {
    return { ...base, state: 'done', detail: av.authMethod === 'subscription' ? 'Signed in with your subscription' : av.authMethod === 'api-key' ? 'Using an API key' : av.authMethod === 'sdk-account' ? 'Signed in with your Cursor account' : 'Signed in' };
  }
  if (!login) return { ...base, state: 'unknown', detail: 'This agent handles its own sign-in. Vocs Code can’t check it; the agent asks when you start.' };
  const action = { kind: 'login' as const, id: login, label: LOGIN_LABELS[login] };
  if (install.state === 'todo') return { ...base, state: 'unknown', detail: 'Available after install', action };
  return av.authenticated === false
    ? { ...base, state: 'todo', detail: 'You’re not signed in yet.', action }
    : { ...base, state: 'todo', detail: 'Vocs Code couldn’t confirm your sign-in. Sign in again, or recheck if you just did.', action };
}

function modelsStep(harness: HarnessId, install: SetupStep, catalog: CatalogState | undefined): SetupStep {
  const base = { id: 'models' as const, title: 'Models' };
  if (HARNESS_BY_ID[harness].capabilities.modelSource === 'acp-config') return { ...base, state: 'unknown', detail: 'The agent lists its models after it starts.' };
  if (install.state === 'todo') return { ...base, state: 'unknown', detail: 'Available after install' };
  if (install.state === 'checking') return { ...base, state: 'checking', detail: 'Waiting for the install check' };
  if (!catalog) return { ...base, state: 'unknown', detail: 'Checked when you pick it' };
  if (catalog.loading) return { ...base, state: 'checking', detail: 'Loading models…' };
  if (catalog.count > 0 && !catalog.error) return { ...base, state: 'done', detail: `${catalog.count} model${catalog.count === 1 ? '' : 's'} available` };
  return { ...base, state: 'todo', detail: 'No models came back. Check your sign-in, then retry.', action: { kind: 'recheck', label: 'Retry' } };
}

export function setupReadiness(input: { harness: HarnessId; name: string; sdk?: boolean; availability?: HarnessAvailability; catalog?: CatalogState }): SetupReadiness {
  const { harness, name, sdk = false, availability: av, catalog } = input;
  const install = installStep(harness, name, sdk, av);
  const signin = signinStep(harness, av, install, catalog);
  const models = modelsStep(harness, install, catalog);
  const steps = [install, signin, models];
  // A sign-in that can't be confirmed is a soft warning: it doesn't block the user from trying.
  const next = steps.find((s) => s.state === 'todo');
  if (next?.id === 'install') return { steps, next, summary: 'Needs install', tone: 'red' };
  if (next?.id === 'signin' && av?.authenticated === false) return { steps, next, summary: 'Needs sign-in', tone: 'amber' };
  if (next?.id === 'signin' && harness === 'native') return { steps, next, summary: 'Needs an API key', tone: 'amber' };
  // A model list still loading doesn't hide what the install and sign-in checks already know.
  if ((install.state === 'checking' || signin.state === 'checking') && !next) return { steps, summary: 'Checking…', tone: 'neutral' };
  if (next?.id === 'signin') return { steps, next, summary: 'Sign-in unconfirmed', tone: 'amber' };
  if (next?.id === 'models') return { steps, next, summary: 'No models', tone: 'amber' };
  if (signin.state === 'unknown') return { steps, summary: harness === 'native' ? 'Built in' : 'Sign-in at start', tone: 'neutral' };
  return { steps, summary: 'Ready', tone: 'green' };
}
