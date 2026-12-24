/** Harness setup/models/availability, subscription limits, skills, instructions, and Pi global config handlers. */
import path from 'node:path';
import { z } from 'zod';
import { HARNESSES } from '../../shared/harness-meta';
import { PUSH_CHANNELS } from '../../shared/ipc';
import { applyModelOverrides } from '../../shared/model-overrides';
import { INLINE_SUBSCRIPTION_PROVIDERS, SUBSCRIPTION_PROVIDERS, type SubscriptionLimits } from '../../shared/subscription-usage';
import type { HarnessAvailability, HarnessId, ModelInfo, ProviderConfig } from '../../shared/types';
import { AppInstructions } from '../app-instructions';
import { createCursorSignIn } from '../cursor-sign-in';
import { listCodexModels } from '../harness/codex-models';
import { readCodexSubscriptionQuota } from '../harness/codex-quota';
import { listHarnessModels } from '../harness/registry';
import { assertHarnessId, openAntigravityUsage, openHarnessLogin, readHarnessSetup, withAppCredentials } from '../harness-setup';
import { isProviderCatalogStale, providersForHarness, refreshHarnessProviders } from '../models/provider-refresh';
import { mergeCodexCatalog } from '../models/codex-catalog';
import { enrichModelsFromProviders } from '../models/static-models';
import { PiConfigStore, runPiCommand } from '../pi-config';
import { HARNESS_PACKAGES, type ToolName } from '../runtime';
import { installFreehand } from '../harness/freehand';
import { providerSecrets } from '../secret-ids';
import { SkillPackService } from '../skill-pack';
import { copySkill, createSkill, deleteSkill, listSkills, locateSkillPath, readSkillDoc } from '../skills';
import { withTimeout } from '../util/async';
import type { HandlerContext } from './context';

/** The CLI whose catalog `harness:models` reads, so a switched runtime misses the model cache. */
const HARNESS_BINARY: Partial<Record<HarnessId, ToolName>> = {
  claude: 'claude',
  codex: 'codex',
  'codex-exec': 'codex',
  pi: 'pi',
  antigravity: 'agy',
  'vocs-harness': 'vh'
};

export function registerHarnessHandlers(ctx: HandlerContext): void {
  const { deps, handle, launchEditor, availabilityCache, availabilityGeneration, invalidateAvailability, modelCatalog } = ctx;
  const { settings, secrets, sessions, runtime } = deps;

  const piConfig =
    deps.piConfig ??
    new PiConfigStore({
      log: deps.log,
      piBinary: () => runtime.resolve('pi')?.path ?? null,
      runPi: (args) => {
        const piPath = runtime.resolve('pi')?.path;
        if (!piPath) return Promise.resolve({ ok: false, code: null, log: '', error: 'pi is not installed — install it from Settings → Harnesses first.' });
        // cwd is the app's userData, never a project: pi install writes global settings, and a
        // repo's .pi/ must not influence the command.
        return runPiCommand(args, { piPath, cwd: deps.desktop.userDataPath(), log: deps.log });
      }
    });
  // Built on first use, like piConfig's runner: hosts and tests wire up only what they exercise,
  // and a registry that never touches the channels must not need a userData path.
  let defaultAppInstructions: AppInstructions | undefined;
  const appInstructions = (): AppInstructions => (defaultAppInstructions ??= deps.appInstructions ?? new AppInstructions(deps.desktop.userDataPath(), deps.log));

  handle('harness:setup', async ({ harness }) => {
    assertHarnessId(harness);
    invalidateAvailability();
    return readHarnessSetup(runtime, settings.get(), harness);
  });
  const signInToCursor = createCursorSignIn((url) => deps.desktop.openExternal(url), async () => {
    invalidateAvailability();
    // A clean Cursor catalog can be cached for a week, and its fingerprint does not include login.
    await modelCatalog().clear('cursor');
  });
  handle('harness:login', async (input) => {
    const request = z.union([
      z.strictObject({ harness: z.literal('cursor') }),
      z.strictObject({ harness: z.enum(['claude', 'codex', 'pi', 'antigravity', 'freehand']), device: z.boolean().optional() })
    ]).parse(input);
    const { harness } = request;
    if (harness === 'cursor') return signInToCursor();
    const result = await openHarnessLogin(runtime, harness, request.device);
    invalidateAvailability();
    await modelCatalog().clear(harness);
    return result;
  });

  let codexQuotaRead: Promise<SubscriptionLimits> | undefined;
  handle('subscriptions:read', (input) => {
    const parsed = z.strictObject({ provider: z.enum(INLINE_SUBSCRIPTION_PROVIDERS) }).safeParse(input);
    if (!parsed.success) throw new Error('Unsupported subscription quota read.');
    // One process per account check, even if the user closes and reopens the panel mid-read.
    return (codexQuotaRead ??= readCodexSubscriptionQuota(runtime).finally(() => {
      codexQuotaRead = undefined;
    }));
  });
  handle('subscriptions:claudeObserved', (input) => {
    const parsed = z.strictObject({ sessionId: z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/) }).safeParse(input);
    if (!parsed.success) throw new Error('Invalid Claude quota request.');
    return sessions.claudeSubscriptionWindows(parsed.data.sessionId);
  });
  handle('subscriptions:openUsage', async (input) => {
    const parsed = z.strictObject({ provider: z.enum(SUBSCRIPTION_PROVIDERS) }).safeParse(input);
    if (!parsed.success) throw new Error('Unsupported subscription usage action.');
    const { provider } = parsed.data;
    if (provider === 'antigravity') {
      const result = await openAntigravityUsage(runtime);
      if (!result.ok) throw new Error(result.error ?? 'Could not open the Antigravity CLI.');
      return { kind: 'terminal' };
    }
    await deps.desktop.openExternal(
      {
        codex: 'https://chatgpt.com/codex/settings/usage',
        claude: 'https://claude.ai/settings/usage',
        cursor: 'https://cursor.com/dashboard/usage'
      }[provider]
    );
    return { kind: 'browser' };
  });

  handle('harness:availability', async (req) => {
    if (req?.id !== undefined) assertHarnessId(req.id);
    if (req?.refresh) invalidateAvailability();
    const generation = availabilityGeneration();
    const ids: HarnessId[] = req?.id ? [req.id] : HARNESSES.map((h) => h.id);
    const out: Partial<Record<HarnessId, HarnessAvailability>> = {};
    await Promise.all(
      ids.map(async (id) => {
        const cached = availabilityCache.get(id);
        if (cached && Date.now() - cached.at < 60_000 && !(req && 'id' in req && req.id)) {
          out[id] = cached.value;
          return;
        }
        const value = withAppCredentials(id, await runtime.availability(id), settings.get());
        if (generation === availabilityGeneration()) availabilityCache.set(id, { at: Date.now(), value });
        deps.analytics.noteHarnessVersion(id, value.version);
        deps.log(
          'debug',
          `harness ${id}: ${value.available ? 'available' : 'unavailable'}${value.version ? ` ${value.version}` : ''}${value.binaryPath ? ` at ${value.binaryPath}` : ''}${value.detail ? ` — ${value.detail}` : ''}`
        );
        out[id] = value;
      })
    );
    return out;
  });

  const providerRefreshInflight = new Map<string, Promise<ModelInfo[] | null>>();
  const codexForPiInflight = new Map<string, Promise<ModelInfo[]>>();
  const saveProviders = async (providers: ProviderConfig[]) => {
    const next = await settings.update({ providers });
    deps.push(PUSH_CHANNELS.settingsChanged, next);
  };
  const fingerprintProviders = (harness: HarnessId, providers: readonly ProviderConfig[]) => {
    const relevant = new Set(providersForHarness(harness, providers).map((p) => p.id));
    if (harness === 'claude') relevant.add('anthropic');
    // Strip `modelsUpdatedAt` so timestamp-only TTL refreshes never bust disk caches, and scope to
    // providers that feed or enrich this harness so unrelated provider refreshes stay isolated.
    return providers
      .filter((p) => relevant.has(p.id) || (p.enabled && p.kind === 'openrouter'))
      .map(({ modelsUpdatedAt: _ignored, ...rest }) => rest);
  };
  const catalogFingerprint = (harness: HarnessId, s: ReturnType<typeof settings.get>): string => {
    const binary = HARNESS_BINARY[harness];
    const codexPath = harness === 'pi' ? runtime.resolve('codex')?.path ?? null : null;
    return JSON.stringify([harness, s.modelOverrides, fingerprintProviders(harness, s.providers), s.binaries, s.claude, binary ? runtime.resolve(binary)?.path ?? null : null, codexPath]);
  };
  const fetchAndCacheCodexModels = async (timeoutMs: number): Promise<ModelInfo[]> => {
    const codexBin = runtime.resolve('codex');
    if (!codexBin) return [];
    const cache = modelCatalog();
    const revision = cache.revision('codex');
    const snapshot = settings.get();
    const fingerprint = catalogFingerprint('codex', snapshot);
    const key = JSON.stringify([revision, fingerprint]);
    const running = codexForPiInflight.get(key);
    if (running) return running;
    const probe = (async () => {
      try {
        const live = await withTimeout(listCodexModels(codexBin.path), timeoutMs, 'codex model list for pi');
        if (!live.length || fingerprint !== catalogFingerprint('codex', settings.get())) return [];
        const models = applyModelOverrides(mergeCodexCatalog(live, snapshot), snapshot.modelOverrides);
        if (!await cache.store('codex', fingerprint, models, revision)) return await cache.peek('codex') ?? [];
        deps.push(PUSH_CHANNELS.modelCatalogChanged, { harness: 'codex', models: enrichModelsFromProviders(models, snapshot.providers) });
        return live;
      } catch (e) {
        deps.log('debug', `codex model list for pi skipped: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      }
    })().finally(() => codexForPiInflight.delete(key));
    codexForPiInflight.set(key, probe);
    return probe;
  };
  const resolveCodexModelsForPi = async (forceRefresh: boolean, onBackgroundRefreshed?: (models: ModelInfo[]) => void): Promise<ModelInfo[]> => {
    const state = await modelCatalog().peekState('codex');
    if (!forceRefresh && state) {
      if (state.stale && onBackgroundRefreshed) {
        void fetchAndCacheCodexModels(8_000).then((live) => {
          if (live.length) onBackgroundRefreshed(live);
        }).catch((e) => {
          deps.log('debug', `background codex model refresh for pi failed: ${e instanceof Error ? e.message : String(e)}`);
        });
      }
      return state.models;
    }
    const live = await fetchAndCacheCodexModels(forceRefresh ? 10_000 : 8_000);
    return live.length ? live : state?.models ?? [];
  };

  handle('harness:models', async ({ harness, refresh, piRuntime }, actor) => {
    assertHarnessId(harness);
    const getApiKey = providerSecrets((id) => secrets.get(id));
    const force = refresh === true;
    const allowProviderRefresh = actor !== 'agent';
    if (force && allowProviderRefresh) {
      await refreshHarnessProviders({
        harness,
        getProviders: () => settings.get().providers,
        getSecret: getApiKey,
        saveProviders,
        force: true,
        inflight: providerRefreshInflight,
        log: deps.log
      });
    }
    const current = settings.get();
    if (harness === 'pi' && piRuntime === 'sdk') {
      // The SDK reads the live Pi profile. Do not read or overwrite the existing CLI disk cache.
      const pushSdkFresh = (fresh: { models: ModelInfo[]; error?: string }) => {
        if (!fresh.error && fresh.models.length) {
          deps.push(PUSH_CHANNELS.modelCatalogChanged, {
            harness,
            piRuntime,
            models: enrichModelsFromProviders(fresh.models, settings.get().providers)
          });
        }
      };
      const codexState = await modelCatalog().peekState('codex');
      let codexModels: ModelInfo[];
      let result: { models: ModelInfo[]; error?: string };
      if (force) {
        codexModels = await resolveCodexModelsForPi(true);
        result = await listHarnessModels({ harness, piRuntime, settings: current, runtime, getApiKey, codexModels });
      } else if (codexState) {
        codexModels = await resolveCodexModelsForPi(false, (live) => {
          void listHarnessModels({ harness, piRuntime, settings: settings.get(), runtime, getApiKey, codexModels: live })
            .then(pushSdkFresh)
            .catch((e) => deps.log('debug', `background pi-sdk codex refresh failed: ${e instanceof Error ? e.message : String(e)}`));
        });
        result = await listHarnessModels({ harness, piRuntime, settings: current, runtime, getApiKey, codexModels });
      } else {
        // Probe Pi SDK first when no Codex cache exists so users without `openai-codex` never wait on Codex.
        result = await listHarnessModels({ harness, piRuntime, settings: current, runtime, getApiKey, codexModels: [] });
        if (result.models.some((m) => m.provider === 'openai-codex')) {
          codexModels = await resolveCodexModelsForPi(false);
          if (codexModels.length) {
            const supplemented = await listHarnessModels({ harness, piRuntime, settings: current, runtime, getApiKey, codexModels });
            if (!supplemented.error && supplemented.models.length) result = supplemented;
          }
        }
      }
      const models = enrichModelsFromProviders(result.models, current.providers);
      if (force && !result.error && models.length) {
        deps.push(PUSH_CHANNELS.modelCatalogChanged, { harness, piRuntime, models });
      }
      return { ...result, models };
    }
    // Discovery spawns the CLI or calls the vendor, so a clean catalog is reused for up to a week
    // with 6-hour stale-while-revalidate background refreshes, unless the user asks for a recheck.
    // The fingerprint is what discovery reads besides keys (a key change clears the cache): a new
    // endpoint, override or binary misses instead of going stale.
    const pushFresh = (fresh: { models: ModelInfo[]; error?: string }) => {
      if (!fresh.error && fresh.models.length) {
        deps.push(PUSH_CHANNELS.modelCatalogChanged, {
          harness,
          models: enrichModelsFromProviders(fresh.models, settings.get().providers)
        });
      }
    };
    const discover = async (forceRefresh: boolean) => {
      const latest = settings.get();
      const resolveCodexModels = harness === 'pi'
        ? () => resolveCodexModelsForPi(forceRefresh, (live) => {
            const snap = settings.get();
            void modelCatalog().get(
              'pi',
              catalogFingerprint('pi', snap),
              () => listHarnessModels({ harness: 'pi', settings: snap, runtime, getApiKey, codexModels: live }),
              { refresh: true }
            ).then(pushFresh).catch((e) => {
              deps.log('debug', `background pi codex catalog refresh failed: ${e instanceof Error ? e.message : String(e)}`);
            });
          })
        : undefined;
      return listHarnessModels({ harness, settings: latest, runtime, getApiKey, resolveCodexModels });
    };
    const fingerprint = catalogFingerprint(harness, current);
    const result = await modelCatalog().get(
      harness,
      fingerprint,
      () => discover(force),
      {
        // `vh models` is quick, and what it lists depends on credentials the fingerprint can't see.
        refresh: force || harness === 'vocs-harness',
        onRevalidated: (fresh) => pushFresh(fresh)
      }
    );
    const enriched = enrichModelsFromProviders(result.models, settings.get().providers);
    if (force && !result.error && enriched.length) {
      deps.push(PUSH_CHANNELS.modelCatalogChanged, { harness, models: enriched });
    }
    // If any enabled provider feeding this harness has a stale catalog, refresh it in the
    // background and push the updated harness catalog only when its model list actually changed.
    if (!force && allowProviderRefresh && providersForHarness(harness, current.providers).some((p) => isProviderCatalogStale(p))) {
      void refreshHarnessProviders({
        harness,
        getProviders: () => settings.get().providers,
        getSecret: getApiKey,
        saveProviders,
        force: false,
        inflight: providerRefreshInflight,
        log: deps.log
      }).then(async ({ modelsChanged }) => {
        if (!modelsChanged) return;
        const latest = settings.get();
        const fresh = await modelCatalog().get(harness, catalogFingerprint(harness, latest), () => discover(false));
        pushFresh(fresh);
      }).catch((e) => {
        deps.log('debug', `background provider catalog refresh failed for ${harness}: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return {
      ...result,
      ...(harness === 'cursor' && result.error ? { error: 'Could not check Cursor models. Showing built-in suggestions when available. Check your Cursor connection and retry.' } : {}),
      models: enriched
    };
  });

  handle('harness:install', async ({ id }) => {
    if (typeof id !== 'string' || (id !== 'pi-sdk' && id !== 'freehand' && !Object.prototype.hasOwnProperty.call(HARNESS_PACKAGES, id))) throw new Error('Unsupported harness installer');
    deps.log('info', `installing ${id} into the app runtime directory`);
    const r = id === 'freehand' ? await installFreehand(runtime) : await runtime.install(id);
    invalidateAvailability();
    // A new runtime can list models the old one did not.
    await modelCatalog().clear();
    // npm's output is the renderer's to show in full; the log keeps the verdict and the tail of a failure.
    if (r.ok) deps.log('info', `installed ${id}`);
    else deps.log('warn', `install of ${id} failed: ${r.log.trim().split('\n').slice(-5).join(' | ').slice(0, 600)}`);
    return r;
  });

  handle('harness:checkUpdates', async (req) => {
    if (req && 'background' in req && req.background && process.env.VOCS_CODE_UPDATER_DISABLE) {
      return {};
    }
    const ids: HarnessId[] = req && 'ids' in req && req.ids?.length ? req.ids : ['claude', 'codex', 'pi', 'acp'];
    const updates = await runtime.checkUpdates(ids);
    for (const [id, u] of Object.entries(updates)) {
      deps.log(
        'debug',
        `harness ${id}: ${u.current ?? 'unknown'} installed, ${u.latest ?? u.error ?? 'unknown'} published${u.newer ? ' (update available)' : ''}${u.reason ? ` — ${u.reason}` : ''}`
      );
    }
    deps.push(PUSH_CHANNELS.harnessUpdatesChanged, updates);
    return updates;
  });

  handle('skills:list', () => listSkills());
  handle('skills:read', ({ path: p }) => readSkillDoc(p));
  // Only paths main itself listed (a skills root or one of its skill folders) may be revealed.
  handle('skills:reveal', async ({ path: p }) => {
    if (locateSkillPath(p)) await deps.desktop.openPath(path.resolve(p));
  });
  handle('skills:openInEditor', async ({ path: p, line }) => {
    const target = path.resolve(p);
    const loc = locateSkillPath(path.dirname(target));
    if (!loc || loc.kind !== 'skill' || path.basename(target) !== 'SKILL.md') return { ok: false, error: 'Path is not a known skill document' };
    return launchEditor(target, line);
  });
  handle('skills:create', (req) => createSkill(req));
  handle('skills:copy', (req) => copySkill(req));
  handle('skills:delete', ({ path: p }) => deleteSkill(p));

  let skillPackService = deps.skillPack;
  const skillPack = () => (skillPackService ??= new SkillPackService({ settings, log: deps.log }));
  // Reconciles before answering, so a harness set up since launch gets the pack when the Skills page opens.
  handle('skillPack:status', () => skillPack().sync());
  handle('skillPack:setEnabled', (input) => {
    const { harness, enabled } = z.strictObject({ harness: z.enum(['claude', 'codex', 'pi']), enabled: z.boolean() }).parse(input);
    return skillPack().setEnabled(harness, enabled);
  });
  handle('skillPack:dismissNotice', () => skillPack().dismissNotice());

  // Base-pi global config. Resource toggles and prompt writes are validated inside PiConfigStore
  // (path containment, type/name allowlists), so a tampered renderer cannot touch other files.
  handle('instructions:read', () => appInstructions().read());
  handle('instructions:write', ({ scope, content }) => appInstructions().write(scope, content));
  handle('pi:setup', () => piConfig.read());
  handle('pi:firstPromptCommands', (input) => {
    const parsed = z.union([z.undefined(), z.strictObject({ piRuntime: z.enum(['cli', 'sdk']).optional() })]).parse(input);
    return piConfig.firstPromptCommands(parsed?.piRuntime === 'sdk' ? [] : (settings.get().pi.extraArgs ?? []));
  });
  handle('pi:preferences', (patch) => piConfig.updatePreferences(patch));
  handle('pi:resource', ({ type, path: p, enabled }) => piConfig.setResourceEnabled(type, p, enabled));
  handle('pi:prompt:write', ({ name, content }) => piConfig.writePrompt(name, content));
  handle('pi:package:install', ({ source }) => piConfig.installPackage(source));
  handle('pi:package:remove', ({ source }) => piConfig.removePackage(source));
  handle('pi:package:update', ({ source }) => piConfig.updatePackages(source));
  handle('pi:package:resource', ({ source, type, path: p, enabled }) => piConfig.setPackageResourceEnabled(source, type, p, enabled));
  handle('pi:subagents', (patch) => piConfig.updateSubagents(patch));
  handle('pi:openInEditor', async ({ path: p, line }) => {
    const target = piConfig.resolveAgentPath(p);
    if (!target) return { ok: false, error: 'Path is outside the pi agent dir' };
    return launchEditor(target, line);
  });
  handle('pi:reveal', async ({ path: p }) => {
    const target = p ? piConfig.resolveAgentPath(p) : piConfig.paths().agentDir;
    if (target) await deps.desktop.openPath(target);
  });
}
