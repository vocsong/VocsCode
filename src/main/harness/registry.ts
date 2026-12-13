/** Maps a harness id to its adapter factory and to the model list that harness can reach. */
import { promises as fs } from 'node:fs';
import type { AppSettings, HarnessId, ModelInfo, PiRuntime } from '../../shared/types';
import { applyModelOverrides } from '../../shared/model-overrides';
import { errorMessage } from '../util/async';
import { spawnableCodex, type RuntimeResolver } from '../runtime';
import { CODEX_STATIC_MODELS, CURSOR_STATIC_MODELS, STATIC_MODELS_BY_PROVIDER } from '../models/static-models';
import { claudeNativeModels, mergeClaudeCatalog, withSavedClaudeModels } from '../models/claude-catalog';
import { mergeCodexCatalog } from '../models/codex-catalog';
import { AcpAdapter } from './acp';
import { listAntigravityModels } from './antigravity';
import { ClaudeAdapter, listClaudeModels, resolveClaudeProviderEnv } from './claude';
import { CodexAppServerAdapter, listCodexModels } from './codex-app-server';
import { CodexExecAdapter } from './codex-exec';
import { NativeAdapter } from './native';
import { freehandModels } from './freehand';
import { codexModelsForPi, mergePiCatalog } from '../models/pi-catalog';
import { PiAdapter, listPiModels } from './pi';
import { discoverPiSdkModels } from './pi-runtime';
import { PROVIDER_ENV_KEYS } from './provider-env';
import type { HarnessAdapter, HarnessContext } from './types';
import { assertOrdinarySession } from '../managed-session';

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

export function createAdapter(id: HarnessId, ctx: HarnessContext): HarnessAdapter {
  assertOrdinarySession(undefined, ctx.sessionId);
  switch (id) {
    case 'claude':
      return new ClaudeAdapter(ctx);
    case 'codex':
      return new CodexAppServerAdapter(ctx);
    case 'codex-exec':
      return new CodexExecAdapter(ctx);
    case 'cursor':
      return new LazyCursorAdapter(ctx);
    case 'pi':
      return new PiAdapter(ctx);
    case 'acp':
      return new AcpAdapter(ctx);
    case 'freehand':
    case 'antigravity':
      return new AcpAdapter(ctx, id);
    case 'native':
      return new NativeAdapter(ctx);
  }
}

/** Models offered before a session process exists; some harnesses use a short-lived catalog probe. */
export async function listHarnessModels(opts: {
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
}): Promise<{ models: ModelInfo[]; error?: string }> {
  const res = await listHarnessModelsRaw(opts);
  return { ...res, models: applyModelOverrides(res.models, opts.settings.modelOverrides) };
}

async function listHarnessModelsRaw(opts: Parameters<typeof listHarnessModels>[0]): Promise<{ models: ModelInfo[]; error?: string }> {
  const { harness, settings, runtime } = opts;
  try {
    switch (harness) {
      case 'claude': {
        const fallback = claudeNativeModels(settings);
        const bin = runtime.resolve('claude');
        if (!bin) return { models: mergeClaudeCatalog(fallback, settings), error: 'Claude Code runtime not found; showing the saved catalog.' };
        try {
          const provider = settings.providers.find((p) => p.id === 'anthropic');
          // The endpoint, key and user settings a session on this provider starts with; the useProviderKey opt-in is applied inside.
          const env = await resolveClaudeProviderEnv(settings, provider, opts.getApiKey);
          const live = await listClaudeModels(bin.path, env, settings.claude.settingSources);
          if (!live.length) return { models: mergeClaudeCatalog(fallback, settings), error: 'Claude Code reported no models; showing the saved catalog.' };
          return { models: mergeClaudeCatalog(withSavedClaudeModels(live, fallback), settings) };
        } catch (e) {
          return { models: mergeClaudeCatalog(fallback, settings), error: `Claude model discovery failed (${errorMessage(e)}); showing the saved catalog.` };
        }
      }
      case 'codex':
      case 'codex-exec': {
        const native = await codexNativeModels(runtime, harness);
        // Only the app-server harness can register a custom provider, so only it lists their models.
        const models = harness === 'codex' ? mergeCodexCatalog(native.models, settings) : native.models;
        return { models, error: native.error };
      }
      case 'cursor': {
        const key = await opts.getApiKey('cursor');
        try {
          const { listCursorModels } = await import('./cursor');
          const models = await listCursorModels(key);
          return { models: models.length ? models : CURSOR_STATIC_MODELS };
        } catch (e) {
          return { models: CURSOR_STATIC_MODELS, error: `Cursor.models.list failed (${errorMessage(e)}); showing the built-in catalog.` };
        }
      }
      case 'pi': {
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
      case 'acp':
        return { models: [], error: 'ACP agents advertise their models once the session starts; pick one from the header afterwards.' };
      case 'freehand':
        return await freehandModels(runtime);
      case 'antigravity': {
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
      case 'native': {
        const out: ModelInfo[] = [];
        for (const p of settings.providers.filter((p) => p.enabled)) {
          const models = p.models.length ? p.models : STATIC_MODELS_BY_PROVIDER[p.id] ?? [];
          out.push(...models.map((m) => ({ ...m, provider: p.id })));
        }
        return { models: out };
      }
    }
  } catch (e) {
    return { models: [], error: errorMessage(e) };
  }
}

/**
 * Codex's own catalog, or the built-in fallback when the CLI is missing or `model/list` fails.
 * Codex exec lists from the binary it will spawn, not the shim the app-server harness runs, so it
 * never offers a model only a newer install knows.
 */
async function codexNativeModels(runtime: RuntimeResolver, harness: 'codex' | 'codex-exec'): Promise<{ models: ModelInfo[]; error?: string }> {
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
