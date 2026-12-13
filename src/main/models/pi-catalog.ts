/**
 * pi's picker lists only what pi's own registry knows, and that registry lags a provider's plan:
 * OpenCode Go shipped DeepSeek V4.1 Flash after the pi model snapshot in use, so the model was in
 * the app's catalog (and on the gateway) but pi never listed it. The app's bundled catalogs are
 * the models Vocs Code itself advertises, and every provider pi already lists is reachable through
 * `--provider`, so those models are merged into the pi picker here — the same seam Claude and
 * Codex already get.
 *
 * Two guards keep the merge honest. Only a provider pi already lists *and* the app has enabled is
 * extended: a chosen model starts the session as `--provider <id> --model <id>`, so a provider pi
 * cannot resolve must never be offered. And only the bundled (offline) catalogs merge, not a
 * provider's raw live `/models` feed — pi's registry stays authoritative for what pi can run, and
 * the merge only fills the gap for models the app already ships with pricing and context metadata.
 * SDK startup also requires exact provider/ID resolution. Neither guard verifies that the
 * upstream endpoint serves every bundled model or that the account can run it.
 */
import type { AppSettings, ModelInfo } from '../../shared/types';
import { CODEX_STATIC_MODELS, STATIC_MODELS_BY_PROVIDER } from './static-models';

/**
 * Maps Codex CLI's `openai` models (plus bundled Codex static fallbacks) onto Pi's `openai-codex`
 * provider so newly released Codex models appear in Pi when the user is signed into Codex in Pi.
 * Clears `isDefault` so Pi's own default model choice stays intact.
 */
export function codexModelsForPi(codexModels: readonly ModelInfo[] = []): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const model of [...codexModels, ...CODEX_STATIC_MODELS]) {
    if (model.provider !== 'openai' && model.provider !== 'openai-codex') continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    const { isDefault: _ignored, ...rest } = model;
    out.push({ ...rest, provider: 'openai-codex' });
  }
  return out;
}

/** Public model metadata the app already bundles (plus live Codex models), restricted to enabled providers. */
export function piCatalogSupplement(settings: AppSettings, extraModels: readonly ModelInfo[] = []): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  const push = (model: ModelInfo) => {
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(model);
  };
  for (const model of extraModels) push(model);
  for (const [id, models] of Object.entries(STATIC_MODELS_BY_PROVIDER)) {
    if (settings.providers.find((p) => p.id === id)?.enabled) {
      for (const model of models) push(model);
    }
  }
  return out;
}

/** Keep Pi's rows first; add only eligible models from providers Pi already lists. */
export function mergePiCatalog(
  native: ModelInfo[],
  settings: AppSettings,
  launchable?: ReadonlySet<string>,
  extraModels: readonly ModelInfo[] = []
): ModelInfo[] {
  const reachable = new Set(native.map((m) => m.provider));
  const seen = new Set(native.map((m) => `${m.provider}/${m.id}`));
  // When a supplemented model omits context/output caps (e.g. Codex `model/list`), inherit from
  // the newest native row on that same provider so context meters and compaction stay accurate.
  const defaultsByProvider = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();
  for (const model of native) {
    const prev = defaultsByProvider.get(model.provider) ?? {};
    defaultsByProvider.set(model.provider, {
      contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : prev.contextWindow,
      maxOutputTokens: model.maxOutputTokens && model.maxOutputTokens > 0 ? model.maxOutputTokens : prev.maxOutputTokens
    });
  }
  const extra = piCatalogSupplement(settings, extraModels).flatMap((model) => {
    const key = `${model.provider}/${model.id}`;
    if (!reachable.has(model.provider) || seen.has(key) || (launchable && !launchable.has(key))) return [];
    seen.add(key);
    const fallback = defaultsByProvider.get(model.provider);
    return [{
      ...model,
      ...(!model.contextWindow && fallback?.contextWindow ? { contextWindow: fallback.contextWindow } : {}),
      ...(!model.maxOutputTokens && fallback?.maxOutputTokens ? { maxOutputTokens: fallback.maxOutputTokens } : {})
    }];
  });
  return [...native, ...extra];
}
