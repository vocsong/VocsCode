/**
 * TTL-aware provider catalog refresh used by `harness:models`. Keeps enabled providers that feed
 * into a harness up to date on explicit Recheck and in the background once `modelsUpdatedAt` goes
 * stale, without ever failing harness discovery or spamming unauthenticated endpoints.
 */
import { isClaudeCapableProvider, isCodexBuiltinProvider, isOpenAiWireProvider } from '../../shared/providers';
import type { HarnessId, ModelInfo, ProviderConfig } from '../../shared/types';
import { errorMessage, withTimeout } from '../util/async';
import { assertProviderEndpoint, fetchProviderModels, resolveProviderApiKey } from './providers';

export const PROVIDER_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const REMOTE_REFRESH_TIMEOUT_MS = 8_000;
const LOCAL_REFRESH_TIMEOUT_MS = 2_000;

/** Providers whose models or metadata are merged into `harness` during catalog discovery. */
export function providersForHarness(harness: HarnessId, providers: readonly ProviderConfig[]): ProviderConfig[] {
  const enabled = providers.filter((p) => p.enabled);
  switch (harness) {
    case 'native':
      return [];
    case 'codex':
      return enabled.filter((p) => !!p.baseUrl && !isCodexBuiltinProvider(p.id) && isOpenAiWireProvider(p));
    case 'claude':
      return enabled.filter((p) => isClaudeCapableProvider(p));
    case 'pi':
      // Pi enriches reasoning efforts from OpenRouter and supplements enabled providers it already lists.
      return enabled.filter((p) => p.kind === 'openrouter' || p.id === 'opencode-go' || p.id === 'deepseek' || p.id === 'openai' || p.id === 'anthropic');
    case 'codex-exec':
    case 'cursor':
    case 'acp':
    case 'freehand':
    case 'vocs-harness':
    case 'antigravity':
      return [];
  }
}

export function isProviderCatalogStale(
  provider: Pick<ProviderConfig, 'modelsUpdatedAt'>,
  now = Date.now(),
  ttlMs = PROVIDER_MODELS_TTL_MS
): boolean {
  const updatedAt = provider.modelsUpdatedAt;
  return typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || now - updatedAt >= ttlMs || now < updatedAt;
}

function hasCustomAuthHeader(provider: ProviderConfig): boolean {
  return Object.keys(provider.headers ?? {}).some((h) => /^(x-api-key|authorization)$/i.test(h));
}

function isLocalProvider(provider: ProviderConfig): boolean {
  return provider.kind === 'ollama' || provider.kind === 'lmstudio';
}

export interface RefreshHarnessProvidersResult {
  /** True when at least one provider fetched successfully and saved an updated `modelsUpdatedAt`. */
  updated: boolean;
  /** True when at least one provider's model list actually changed compared to what was saved. */
  modelsChanged: boolean;
}

export interface RefreshHarnessProvidersOptions {
  harness: HarnessId;
  getProviders: () => ProviderConfig[];
  getSecret: (id: string) => Promise<string | undefined>;
  saveProviders: (providers: ProviderConfig[], info: { modelsChanged: boolean }) => Promise<void>;
  force: boolean;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
  fetchModels?: (provider: ProviderConfig, apiKey: string | undefined) => Promise<ModelInfo[]>;
  log?: (level: 'debug' | 'warn', message: string) => void;
  /** Optional in-flight map so concurrent callers share one refresh per provider id. */
  inflight?: Map<string, Promise<ModelInfo[] | null>>;
}

/**
 * Refreshes eligible enabled providers for `harness` and saves any non-empty updates.
 * Distinguishes timestamp-only refreshes from actual model list changes so unchanged catalogs
 * do not bust disk caches or reset open pickers. Never throws.
 */
export async function refreshHarnessProviders(opts: RefreshHarnessProvidersOptions): Promise<RefreshHarnessProvidersResult> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? PROVIDER_MODELS_TTL_MS;
  const fetchModels = opts.fetchModels ?? fetchProviderModels;
  const candidates = providersForHarness(opts.harness, opts.getProviders()).filter((p) => {
    if (!opts.force && !isProviderCatalogStale(p, now(), ttlMs)) return false;
    // Do not probe local servers in silent background mode; only refresh them on explicit Recheck.
    if (!opts.force && isLocalProvider(p)) return false;
    return true;
  });
  if (!candidates.length) return { updated: false, modelsChanged: false };

  const updates = new Map<string, { models: ModelInfo[]; updatedAt: number }>();
  await Promise.all(
    candidates.map(async (provider) => {
      try {
        assertProviderEndpoint(provider);
        const apiKey = await resolveProviderApiKey(provider, opts.getSecret);
        // Only contact endpoints that have credentials configured, local servers on explicit
        // recheck, or an OpenRouter catalog the user already opted into populating. A fresh
        // default install ships OpenRouter enabled with no key and an empty catalog; it must not
        // make unprompted network calls or flood Codex/Claude pickers with unusable models.
        const canFetch =
          !!apiKey ||
          hasCustomAuthHeader(provider) ||
          (provider.kind === 'openrouter' && provider.models.length > 0) ||
          (opts.force && isLocalProvider(provider));
        if (!canFetch) return;

        const run = async (): Promise<ModelInfo[] | null> => {
          const timeoutMs = opts.timeoutMs ?? (isLocalProvider(provider) ? LOCAL_REFRESH_TIMEOUT_MS : REMOTE_REFRESH_TIMEOUT_MS);
          const models = await withTimeout(fetchModels(provider, apiKey), timeoutMs, `${provider.id} model refresh`);
          return models.length ? models : null;
        };

        const inflight = opts.inflight;
        let pending = inflight?.get(provider.id);
        if (!pending) {
          pending = run().finally(() => {
            if (inflight && inflight.get(provider.id) === pending) inflight.delete(provider.id);
          });
          inflight?.set(provider.id, pending);
        }
        const models = await pending;
        if (models?.length) updates.set(provider.id, { models, updatedAt: now() });
      } catch (e) {
        opts.log?.('debug', `provider catalog refresh skipped for ${provider.id}: ${errorMessage(e)}`);
      }
    })
  );

  if (!updates.size) return { updated: false, modelsChanged: false };
  const latest = opts.getProviders();
  let modelsChanged = false;
  const next = latest.map((p) => {
    const hit = updates.get(p.id);
    if (!hit) return p;
    if (JSON.stringify(p.models) !== JSON.stringify(hit.models)) modelsChanged = true;
    return { ...p, models: hit.models, modelsUpdatedAt: hit.updatedAt };
  });
  await opts.saveProviders(next, { modelsChanged });
  return { updated: true, modelsChanged };
}
