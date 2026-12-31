/** The main process's side of each harness: its adapter, its model list and what feeds that list. */
import { promises as fs } from 'node:fs';
import { isClaudeCapableProvider, isCodexBuiltinProvider, isOpenAiWireProvider } from '../../shared/providers';
import type { AppSettings, HarnessId, ModelInfo, PiRuntime, ProviderConfig } from '../../shared/types';
import { applyModelOverrides } from '../../shared/model-overrides';
import { errorMessage } from '../util/async';
import { spawnableCodex, type RuntimeResolver } from '../runtime';
import { CODEX_STATIC_MODELS, CURSOR_STATIC_MODELS } from '../models/static-models';
import { claudeNativeModels, mergeClaudeCatalog, withSavedClaudeModels } from '../models/claude-catalog';
import { mergeCodexCatalog } from '../models/codex-catalog';
import { AcpAdapter } from './acp';
import { listAntigravityModels } from './antigravity';
import { ClaudeAdapter, listClaudeModels, resolveClaudeProviderEnv } from './claude';
import { CodexAppServerAdapter, listCodexModels } from './codex-app-server';
import { CodexExecAdapter } from './codex-exec';
import { NATIVE_RETIRED } from '../../shared/harness-meta';
import { freehandModels } from './freehand';
import { listVocsHarnessModels } from './vocs-harness';
import { codexModelsForPi, mergePiCatalog } from '../models/pi-catalog';
import { PiAdapter, listPiModels } from './pi';
import { discoverPiSdkModels } from './pi-runtime';
import { PROVIDER_ENV_KEYS } from './provider-env';
import type { HarnessAdapter, HarnessContext } from './types';

/**
 * Loads `./cursor` (and `@cursor/sdk`) only when a Cursor session actually runs, keeping the
 * ~200 ms SDK import off the main-process startup path.
 */
class LazyCursorAdapter implements HarnessAdapter {
  readonly id = 'cursor' as const;
  private inner: HarnessAdapter | null = null;
  private loading: Promise<HarnessAdapter> | null = null;

  constructor(private readonly ctx: HarnessContext) {}

  get busy(): boolean {
    return this.inner?.busy ?? false;
  }

  private load(): Promise<HarnessAdapter> {
    if (this.inner) return Promise.resolve(this.inner);
    this.loading ??= import('./cursor').then(({ CursorAdapter }) => {
      const adapter = new CursorAdapter(this.ctx);
      this.inner = adapter;
      return adapter;
    });
    return this.loading;
  }

  async start(): Promise<void> {
    return (await this.load()).start();
  }

  async send(input: Parameters<HarnessAdapter['send']>[0]): Promise<void> {
    return (await this.load()).send(input);
  }

  async interrupt(): Promise<void> {
    if (this.inner) await this.inner.interrupt();
    else if (this.loading) {
      await this.loading.then((a) => a.interrupt()).catch((e) => {
        this.ctx.log('debug', `cursor interrupt while loading skipped: ${errorMessage(e)}`);
      });
    }
  }

  async setModel(model: Parameters<HarnessAdapter['setModel']>[0]): Promise<void> {
    return (await this.load()).setModel(model);
  }

  async setEffort(effort: Parameters<HarnessAdapter['setEffort']>[0]): Promise<void> {
    return (await this.load()).setEffort(effort);
  }

  async setPermissionMode(mode: Parameters<HarnessAdapter['setPermissionMode']>[0]): Promise<void> {
    return (await this.load()).setPermissionMode(mode);
  }

  async listModels(): Promise<ModelInfo[]> {
    return (await this.load()).listModels?.() ?? CURSOR_STATIC_MODELS;
  }

  async dispose(): Promise<void> {
    if (this.inner) await this.inner.dispose();
    else if (this.loading) {
      await this.loading.then((a) => a.dispose()).catch((e) => {
        this.ctx.log('debug', `cursor dispose while loading skipped: ${errorMessage(e)}`);
      });
    }
  }
}

interface ListModelsOptions {
  harness: HarnessId;
  piRuntime?: PiRuntime;
  settings: AppSettings;
  runtime: RuntimeResolver;
  getApiKey: (id: string) => Promise<string | undefined>;
  /** Optional Codex catalog models used to supplement Pi's `openai-codex` provider. */
  codexModels?: readonly ModelInfo[];
  /** Lazy Codex catalog loader invoked for Pi CLI only when Pi exposes `openai-codex`. */
  resolveCodexModels?: () => Promise<readonly ModelInfo[]>;
  log?: (m: string) => void;
}
type ModelList = { models: ModelInfo[]; error?: string };

/** What only the main process may load for a harness. Facts the renderer reads too are in shared/harness-meta.ts. */
interface HarnessRuntime {
  create(ctx: HarnessContext): HarnessAdapter;
  listModels(opts: ListModelsOptions): Promise<ModelList>;
  /** Whether this enabled provider's saved models or metadata are merged into the harness's list. */
  usesProvider(provider: ProviderConfig): boolean;
  /** The npm SDK shipped with the app that it can't start without. Setup reports it when it's missing. */
  sdkPackage?: string;
}

const noProviders = () => false;

/** Leaving a harness out is a type error. */
export const HARNESS_RUNTIME: Record<HarnessId, HarnessRuntime> = {
  claude: {
    create: (ctx) => new ClaudeAdapter(ctx),
    listModels: claudeModels,
    usesProvider: isClaudeCapableProvider,
    sdkPackage: '@anthropic-ai/claude-agent-sdk'
  },
  codex: {
    create: (ctx) => new CodexAppServerAdapter(ctx),
    // Only the app-server harness can register a custom provider, so only it lists their models.
    listModels: async ({ runtime, settings }) => {
      const native = await codexNativeModels(runtime, 'codex');
      return { models: mergeCodexCatalog(native.models, settings), error: native.error };
    },
    usesProvider: (p) => !!p.baseUrl && !isCodexBuiltinProvider(p.id) && isOpenAiWireProvider(p)
  },
  'codex-exec': {
    create: (ctx) => new CodexExecAdapter(ctx),
    listModels: ({ runtime }) => codexNativeModels(runtime, 'codex-exec'),
    usesProvider: noProviders,
    sdkPackage: '@openai/codex-sdk'
  },
  cursor: {
    create: (ctx) => new LazyCursorAdapter(ctx),
    listModels: cursorModels,
    usesProvider: noProviders
  },
  pi: {
    create: (ctx) => new PiAdapter(ctx),
    listModels: piModels,
    // Pi enriches reasoning efforts from OpenRouter and supplements enabled providers it already lists.
    usesProvider: (p) => p.kind === 'openrouter' || ['opencode-go', 'deepseek', 'openai', 'anthropic'].includes(p.id)
  },
  acp: {
    create: (ctx) => new AcpAdapter(ctx),
    listModels: async () => ({ models: [], error: 'ACP agents advertise their models once the session starts; pick one from the header afterwards.' }),
    usesProvider: noProviders
  },
  freehand: {
    create: (ctx) => new AcpAdapter(ctx, 'freehand'),
    listModels: ({ runtime }) => freehandModels(runtime),
    usesProvider: noProviders
  },
  'vocs-harness': {
    create: (ctx) => new AcpAdapter(ctx, 'vocs-harness'),
    listModels: ({ runtime, getApiKey }) => listVocsHarnessModels(runtime, getApiKey),
    usesProvider: noProviders
  },
  antigravity: {
    create: (ctx) => new AcpAdapter(ctx, 'antigravity'),
    listModels: antigravityModels,
    usesProvider: noProviders
  },
  native: {
    create: () => { throw new Error(NATIVE_RETIRED); },
    listModels: async () => ({ models: [], error: NATIVE_RETIRED }),
    usesProvider: noProviders
  }
};

export function createAdapter(id: HarnessId, ctx: HarnessContext): HarnessAdapter {
  return HARNESS_RUNTIME[id].create(ctx);
}

/** Models offered before a session process exists; some harnesses use a short-lived catalog probe. */
export async function listHarnessModels(opts: ListModelsOptions): Promise<ModelList> {
  const harness = HARNESS_RUNTIME[opts.harness];
  let list: ModelList;
  try {
    list = await harness.listModels(opts);
  } catch (e) {
    list = { models: [], error: errorMessage(e) };
  }
  return { ...list, models: applyModelOverrides(list.models, opts.settings.modelOverrides) };
}

async function claudeModels({ settings, runtime, getApiKey }: ListModelsOptions): Promise<ModelList> {
  const fallback = claudeNativeModels(settings);
  const bin = runtime.resolve('claude');
  if (!bin) return { models: mergeClaudeCatalog(fallback, settings), error: 'Claude Code runtime not found; showing the saved catalog.' };
  try {
    const provider = settings.providers.find((p) => p.id === 'anthropic');
    // The endpoint, key and user settings a session on this provider starts with; the useProviderKey opt-in is applied inside.
    const env = await resolveClaudeProviderEnv(settings, provider, getApiKey);
    const live = await listClaudeModels(bin.path, env, settings.claude.settingSources);
    if (!live.length) return { models: mergeClaudeCatalog(fallback, settings), error: 'Claude Code reported no models; showing the saved catalog.' };
    return { models: mergeClaudeCatalog(withSavedClaudeModels(live, fallback), settings) };
  } catch (e) {
    return { models: mergeClaudeCatalog(fallback, settings), error: `Claude model discovery failed (${errorMessage(e)}); showing the saved catalog.` };
  }
}

async function cursorModels({ getApiKey }: ListModelsOptions): Promise<ModelList> {
  const key = await getApiKey('cursor');
  try {
    const { listCursorModels } = await import('./cursor');
    const models = await listCursorModels(key);
    return { models: models.length ? models : CURSOR_STATIC_MODELS };
  } catch (e) {
    return { models: CURSOR_STATIC_MODELS, error: `Cursor.models.list failed (${errorMessage(e)}); showing the built-in catalog.` };
  }
}

async function piModels(opts: ListModelsOptions): Promise<ModelList> {
  const { settings, runtime } = opts;
  if (opts.piRuntime === 'sdk') {
    const piCodex = codexModelsForPi(opts.codexModels ?? []);
    const models = await discoverPiSdkModels(settings, runtime, piCodex);
    return models.length ? { models } : { models, error: 'Pi reported no available models. Sign in with Pi or configure a provider in the Pi profile.' };
  }
  const bin = runtime.resolve('pi');
  if (!bin) return { models: [], error: 'pi is not installed.' };
  const env: NodeJS.ProcessEnv = {};
  for (const [pid, envKey] of Object.entries(PROVIDER_ENV_KEYS)) {
    if (!process.env[envKey]) {
      const k = await opts.getApiKey(pid);
      if (k) env[envKey] = k;
    }
  }
  const native = await listPiModels(bin.path, env);
  // Only resolve Codex models when Pi actually exposes `openai-codex`, so Pi users without
  // Codex configured never wait on a Codex CLI probe.
  const rawCodex = native.some((m) => m.provider === 'openai-codex')
    ? opts.codexModels ?? (opts.resolveCodexModels ? await opts.resolveCodexModels() : [])
    : [];
  return { models: mergePiCatalog(native, settings, undefined, codexModelsForPi(rawCodex)) };
}

async function antigravityModels({ runtime }: ListModelsOptions): Promise<ModelList> {
  const bin = runtime.resolve('agy');
  if (!bin) return { models: [], error: 'Antigravity CLI (agy) was not found; install it to list your Google account’s models.' };
  const cwd = runtime.runtimePaths.appRuntimeDir;
  await fs.mkdir(cwd, { recursive: true });
  try {
    const models = await listAntigravityModels(bin.path, cwd);
    return models.length ? { models } : { models, error: 'Antigravity CLI reported no models; pick one from the session header after it starts.' };
  } catch (e) {
    return { models: [], error: `Antigravity model discovery failed (${errorMessage(e)}).` };
  }
}

/**
 * Codex's own catalog, or the built-in fallback when the CLI is missing or `model/list` fails.
 * Codex exec lists from the binary it will spawn, not the shim the app-server harness runs, so it
 * never offers a model only a newer install knows.
 */
async function codexNativeModels(runtime: RuntimeResolver, harness: 'codex' | 'codex-exec'): Promise<ModelList> {
  const resolved = runtime.resolve('codex');
  const bin = harness === 'codex-exec' ? spawnableCodex(resolved, runtime.runtimePaths?.appRoot) : resolved;
  if (!bin) return { models: CODEX_STATIC_MODELS, error: 'Codex CLI not found; showing the built-in catalog.' };
  try {
    const models = await listCodexModels(bin.path);
    return models.length ? { models } : { models: CODEX_STATIC_MODELS, error: 'Codex reported no models; showing the built-in catalog.' };
  } catch (e) {
    return { models: CODEX_STATIC_MODELS, error: `model/list failed (${errorMessage(e)}); showing the built-in catalog.` };
  }
}
