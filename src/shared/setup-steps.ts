/**
 * One plain-language readiness model for every harness choice New Session offers: Install → Sign in →
 * Models, each with at most one next action. New Session's checklist, its cards and Settings →
 * Harnesses all read this, so they cannot disagree. Read-only: no credentials cross this boundary.
 */
import type { AppSettings, HarnessAvailability, HarnessId } from './types';
import { HARNESS_BY_ID } from './harness-meta';
import { ANTIGRAVITY_INSTALL_URL, INSTALL_HARNESS, LOGIN_HARNESS, type InstallableHarnessId, type LoginHarnessId } from './harness-setup';

export type StepState = 'done' | 'todo' | 'unknown' | 'checking';
export type SetupAction =
  /** `replacesSdkPath`: the failing Pi SDK path, as saved; cleared after a successful install only if it is still that value. */
  | { kind: 'install'; id: InstallableHarnessId | 'pi-sdk'; label: string; replacesSdkPath?: string }
  | { kind: 'login'; id: LoginHarnessId; label: string }
  | { kind: 'providers'; label: string }
  | { kind: 'recheck'; label: string }
  /** A pinned path or runtime choice is what fails; the fix is to change it, not to install another copy. */
  | { kind: 'path'; label: string }
  | { kind: 'link'; url: string; label: string };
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
export interface ReadinessInput {
  harness: HarnessId;
  name: string;
  sdk?: boolean;
  availability?: HarnessAvailability;
  catalog?: CatalogState;
  /** The user pinned this harness's executable or chose its bundled-only runtime (see `harnessPinned`). */
  pinned?: boolean;
  /** ACP only: the command of the agent preset in question. Only DeepSeek Harness (`dsh`) is checked. */
  acpCommand?: string;
}

export const LOGIN_LABELS: Record<LoginHarnessId, string> = {
  claude: 'Sign in with Claude', codex: 'Sign in with ChatGPT', pi: 'Sign in to a provider', antigravity: 'Sign in with Google', cursor: 'Sign in with Cursor', freehand: 'Connect FreeHand'
};

/** The executable override each harness reads from Settings → Harnesses → Advanced. */
export const HARNESS_PATH_SETTING: Partial<Record<HarnessId, keyof AppSettings['binaries']>> = {
  claude: 'claude', codex: 'codex', 'codex-exec': 'codex', pi: 'pi', acp: 'dsh', antigravity: 'agy'
};

/** True when an install into the app's runtime folder can't change what this harness runs. */
export function harnessPinned(settings: Pick<AppSettings, 'binaries' | 'claude' | 'codex'> | null | undefined, harness: HarnessId): boolean {
  if (!settings) return false;
  const tool = HARNESS_PATH_SETTING[harness];
  if (tool && settings.binaries?.[tool]?.trim()) return true;
  if (harness === 'claude') return settings.claude?.runtime === 'bundled';
  if (harness === 'codex' || harness === 'codex-exec') return settings.codex?.runtime === 'bundled';
  return false;
}

const SOURCE_TEXT = { settings: 'the path in Settings', 'app-runtime': 'installed by Vocs Code', pi: 'from your Pi installation' } as const;
/** The worker's fixed diagnostics that mean the selected install can't serve as the SDK. */
const SDK_INSTALL_FAILURE = /does not provide the supported Pi|Cannot locate the SDK|No Pi SDK installation was found/;

function installStep({ harness, name, sdk = false, availability: av, catalog, pinned, acpCommand }: ReadinessInput): SetupStep {
  const base = { id: 'install' as const, title: 'Install' };
  if (!av) return { ...base, state: 'checking', detail: 'Checking this computer…' };
  if (sdk) {
    const s = av.piSdk;
    if (!s) return { ...base, state: 'checking', detail: 'Checking for the Pi SDK…' };
    const rejected = !!catalog?.error && SDK_INSTALL_FAILURE.test(catalog.error);
    if (s.compatible && !rejected) return { ...base, state: 'done', detail: `Pi SDK ${s.version ?? s.required}, ${s.source ? SOURCE_TEXT[s.source] : 'installed'}` };
    const install = {
      kind: 'install' as const, id: 'pi-sdk' as const, label: `Install Pi SDK ${s.required}`,
      ...(s.source === 'settings' && s.configured ? { replacesSdkPath: s.configured } : {})
    };
    const detail = s.source === 'settings'
      ? `The Pi SDK path in Settings ${s.compatible ? 'couldn’t start' : s.version ? `is version ${s.version}` : 'isn’t a Pi SDK install'}; this mode needs ${s.required}. Installing switches to Vocs Code’s own copy and clears that path.`
      : s.compatible
        ? `The selected Pi SDK couldn’t start. Vocs Code can install a fresh copy of ${s.required} in its own folder.`
        : s.source === 'pi'
          ? `Your Pi is ${s.version ?? 'a version this mode can’t use'}; Pi SDK mode needs ${s.required}. Vocs Code installs it in its own folder, so your Pi CLI stays as it is.`
          : `Pi SDK mode needs Pi ${s.required}. Vocs Code installs it in its own folder.`;
    return { ...base, state: 'todo', detail, action: install };
  }
  if (harness === 'acp' && acpCommand && acpCommand !== 'dsh') {
    return { ...base, state: 'unknown', detail: `Vocs Code starts ${acpCommand} when the session starts; it can’t check that install ahead of time.` };
  }
  if (av.available) return { ...base, state: 'done', detail: av.source === 'bundled' ? 'Included with Vocs Code' : `Installed${av.version ? ` · ${av.version}` : ''}` };
  const detail = av.detail || `${name} isn’t installed on this computer.`;
  if (pinned) return { ...base, state: 'todo', detail: `${detail} The path or runtime chosen in Settings is what’s failing, so installing another copy won’t help.`, action: { kind: 'path', label: 'Check the path' } };
  if (harness === 'antigravity') return { ...base, state: 'todo', detail, action: { kind: 'link', url: ANTIGRAVITY_INSTALL_URL, label: 'Get the Antigravity CLI' } };
  const id = INSTALL_HARNESS[harness];
  return { ...base, state: 'todo', detail, ...(id ? { action: { kind: 'install', id, label: id === 'dsh' ? 'Install DeepSeek Harness' : `Install ${name}` } } : {}) };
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
  const retry = { kind: 'recheck' as const, label: 'Retry' };
  if (catalog.count > 0) return { ...base, state: 'todo', detail: `The model list couldn’t be checked, so these may be saved suggestions rather than what your account can use. ${catalog.error}`, action: retry };
  return { ...base, state: 'todo', detail: catalog.error || 'No models came back. Check your sign-in, then retry.', action: retry };
}

export function setupReadiness(input: ReadinessInput): SetupReadiness {
  const { harness, availability: av, catalog } = input;
  const install = installStep(input);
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
  if (next?.id === 'models') return { steps, next, summary: catalog && catalog.count > 0 ? 'Models unverified' : 'No models', tone: 'amber' };
  if (signin.state === 'unknown') return { steps, summary: harness === 'native' ? 'Built in' : 'Sign-in at start', tone: 'neutral' };
  return { steps, summary: 'Ready', tone: 'green' };
}
