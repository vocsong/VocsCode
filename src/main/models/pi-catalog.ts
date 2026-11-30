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
import { STATIC_MODELS_BY_PROVIDER } from './static-models';

/** Public model metadata the app already bundles, restricted to enabled providers. */
export function piCatalogSupplement(settings: AppSettings): ModelInfo[] {
  return Object.entries(STATIC_MODELS_BY_PROVIDER).flatMap(([id, models]) =>
    settings.providers.find((p) => p.id === id)?.enabled ? models : []);
}

/** Keep Pi's rows first; add only eligible bundled models from providers Pi already lists. */
export function mergePiCatalog(native: ModelInfo[], settings: AppSettings, launchable?: ReadonlySet<string>): ModelInfo[] {
  const reachable = new Set(native.map((m) => m.provider));
  const seen = new Set(native.map((m) => `${m.provider}/${m.id}`));
  const extra = piCatalogSupplement(settings).filter((model) => {
    const key = `${model.provider}/${model.id}`;
    if (!reachable.has(model.provider) || seen.has(key) || (launchable && !launchable.has(key))) return false;
    seen.add(key);
    return true;
  });
  return [...native, ...extra];
}
