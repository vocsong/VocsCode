/** Provider catalog TTL, credential gating, harness mapping, and OpenAI-compatible capability detection. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_MODELS_TTL_MS,
  isProviderCatalogStale,
  providersForHarness,
  refreshHarnessProviders
} from '../src/main/models/provider-refresh';
import { inferOpenAiCompatibleCapabilities } from '../src/main/models/providers';
import { defaultSettings } from '../src/main/settings';
import type { ModelInfo, ProviderConfig } from '../src/shared/types';

const makeProvider = (overrides: Partial<ProviderConfig>): ProviderConfig => ({
  id: 'custom',
  kind: 'openai-compatible',
  name: 'Custom',
  baseUrl: 'https://api.example.com/v1',
  hasApiKey: false,
  models: [],
  enabled: true,
  ...overrides
});

describe('inferOpenAiCompatibleCapabilities', () => {
  it('detects vision and reasoning for gpt-6+ releases such as gpt-6.3-astra', () => {
    expect(inferOpenAiCompatibleCapabilities('gpt-6.3-astra')).toEqual({ supportsImages: true, supportsReasoning: true });
    expect(inferOpenAiCompatibleCapabilities('gpt-6-sol')).toEqual({ supportsImages: true, supportsReasoning: true });
    expect(inferOpenAiCompatibleCapabilities('gpt-10-preview')).toEqual({ supportsImages: true, supportsReasoning: true });
    expect(inferOpenAiCompatibleCapabilities('gpt-5.6-luna')).toEqual({ supportsImages: true, supportsReasoning: true });
    expect(inferOpenAiCompatibleCapabilities('gpt-4o')).toEqual({ supportsImages: true, supportsReasoning: false });
    expect(inferOpenAiCompatibleCapabilities('o4-mini')).toEqual({ supportsImages: false, supportsReasoning: true });
    expect(inferOpenAiCompatibleCapabilities('llama-3.1-8b-instruct')).toEqual({ supportsImages: false, supportsReasoning: false });
  });
});

describe('provider catalog freshness', () => {
  beforeEach(() => { vi.stubEnv('OPENROUTER_API_KEY', undefined); });
  afterEach(() => vi.unstubAllEnvs());

  it('treats missing, expired, or clock-skewed modelsUpdatedAt as stale', () => {
    const now = 10_000_000;
    expect(isProviderCatalogStale(makeProvider({}), now)).toBe(true);
    expect(isProviderCatalogStale(makeProvider({ modelsUpdatedAt: now - PROVIDER_MODELS_TTL_MS + 1 }), now)).toBe(false);
    expect(isProviderCatalogStale(makeProvider({ modelsUpdatedAt: now - PROVIDER_MODELS_TTL_MS }), now)).toBe(true);
    expect(isProviderCatalogStale(makeProvider({ modelsUpdatedAt: now + 60_000 }), now)).toBe(true);
  });

  it('selects enabled providers that merge into each harness', () => {
    const base = defaultSettings();
    const providers = base.providers.map((p) => (p.id === 'opencode-go' ? { ...p, enabled: true } : p));
    expect(providersForHarness('codex', providers).map((p) => p.id)).toEqual(
      expect.arrayContaining(['deepseek', 'openrouter', 'opencode-go'])
    );
    expect(providersForHarness('codex', providers).map((p) => p.id)).not.toContain('openai');
    expect(providersForHarness('claude', providers).map((p) => p.id)).toEqual(
      expect.arrayContaining(['anthropic', 'deepseek', 'openrouter', 'opencode-go'])
    );
    expect(providersForHarness('pi', providers).map((p) => p.id)).toContain('openrouter');
    expect(providersForHarness('cursor', providers)).toEqual([]);
  });

  it('refreshes stale or forced eligible providers and skips unconfigured key-gated ones', async () => {
    const now = 20_000_000;
    const base = defaultSettings();
    const initialProviders = base.providers.map((p) => {
      if (p.id === 'openrouter') return { ...p, enabled: true, models: [{ id: 'old', provider: 'openrouter', displayName: 'Old' }], modelsUpdatedAt: now - PROVIDER_MODELS_TTL_MS - 1 };
      if (p.id === 'deepseek') return { ...p, enabled: true, models: [{ id: 'ds-old', provider: 'deepseek', displayName: 'DS Old' }], modelsUpdatedAt: now - 1000 };
      if (p.id === 'ollama') return { ...p, enabled: false };
      return p;
    });

    let stored = initialProviders;
    const updatedCalls: Array<{ providers: ProviderConfig[]; modelsChanged: boolean }> = [];
    const freshOr: ModelInfo[] = [{ id: 'openai/gpt-6.3-astra', provider: 'openrouter', displayName: 'GPT-6.3 Astra' }];
    const freshDs: ModelInfo[] = [{ id: 'deepseek-v4-pro', provider: 'deepseek', displayName: 'DeepSeek V4 Pro' }];
    const fetchModels = vi.fn(async (p: ProviderConfig) => (p.id === 'openrouter' ? freshOr : freshDs));

    // Non-forced: refreshes stale openrouter (public /models), skips fresh deepseek.
    const res1 = await refreshHarnessProviders({
      harness: 'codex',
      getProviders: () => stored,
      getSecret: async (id) => (id === 'deepseek' ? 'sk-ds' : undefined),
      saveProviders: async (next, info) => {
        stored = next;
        updatedCalls.push({ providers: next, modelsChanged: info.modelsChanged });
      },
      force: false,
      now: () => now,
      fetchModels
    });
    expect(res1).toEqual({ updated: true, modelsChanged: true });
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(fetchModels.mock.calls[0]?.[0].id).toBe('openrouter');
    expect(stored.find((p) => p.id === 'openrouter')?.models).toEqual(freshOr);
    expect(stored.find((p) => p.id === 'openrouter')?.modelsUpdatedAt).toBe(now);

    // Forced: refreshes both openrouter and keyed deepseek; unkeyed providers are skipped without error.
    fetchModels.mockClear();
    const res2 = await refreshHarnessProviders({
      harness: 'codex',
      getProviders: () => stored,
      getSecret: async (id) => (id === 'deepseek' ? 'sk-ds' : undefined),
      saveProviders: async (next, info) => {
        stored = next;
        updatedCalls.push({ providers: next, modelsChanged: info.modelsChanged });
      },
      force: true,
      now: () => now + 500,
      fetchModels
    });
    expect(res2).toEqual({ updated: true, modelsChanged: true });
    expect(fetchModels.mock.calls.map(([p]) => p.id).sort()).toEqual(['deepseek', 'openrouter']);
    expect(stored.find((p) => p.id === 'deepseek')?.models).toEqual(freshDs);

    // Timestamp-only refresh (identical model lists) reports modelsChanged: false so caches stay intact.
    fetchModels.mockClear();
    const res3 = await refreshHarnessProviders({
      harness: 'codex',
      getProviders: () => stored,
      getSecret: async (id) => (id === 'deepseek' ? 'sk-ds' : undefined),
      saveProviders: async (next, info) => {
        stored = next;
        updatedCalls.push({ providers: next, modelsChanged: info.modelsChanged });
      },
      force: true,
      now: () => now + 1000,
      fetchModels
    });
    expect(res3).toEqual({ updated: true, modelsChanged: false });
    expect(updatedCalls.at(-1)?.modelsChanged).toBe(false);
    expect(stored.find((p) => p.id === 'deepseek')?.modelsUpdatedAt).toBe(now + 1000);
  });

  it('keeps existing models when a provider fetch fails', async () => {
    const now = 30_000_000;
    const base = defaultSettings();
    const existing: ModelInfo[] = [{ id: 'openai/gpt-6.2', provider: 'openrouter', displayName: 'GPT-6.2' }];
    let stored = base.providers.map((p) => (p.id === 'openrouter' ? { ...p, enabled: true, models: existing } : { ...p, enabled: false }));
    const saveProviders = vi.fn(async (next: ProviderConfig[]) => { stored = next; });
    const log = vi.fn();
    const res = await refreshHarnessProviders({
      harness: 'codex',
      getProviders: () => stored,
      getSecret: async () => undefined,
      saveProviders,
      force: true,
      now: () => now,
      fetchModels: async () => { throw new Error('network down'); },
      log
    });
    expect(res).toEqual({ updated: false, modelsChanged: false });
    expect(saveProviders).not.toHaveBeenCalled();
    expect(stored.find((p) => p.id === 'openrouter')?.models).toEqual(existing);
    expect(log).toHaveBeenCalled();
  });

  it('does not contact OpenRouter when it has neither a key nor a previously populated catalog', async () => {
    const base = defaultSettings();
    const stored = base.providers.map((p) => (p.id === 'openrouter' ? { ...p, enabled: true, models: [] } : { ...p, enabled: false }));
    const fetchModels = vi.fn(async () => [{ id: 'openai/gpt-6.3-astra', provider: 'openrouter', displayName: 'GPT-6.3 Astra' }]);
    const res = await refreshHarnessProviders({
      harness: 'codex',
      getProviders: () => stored,
      getSecret: async () => undefined,
      saveProviders: async () => undefined,
      force: true,
      fetchModels
    });
    expect(res).toEqual({ updated: false, modelsChanged: false });
    expect(fetchModels).not.toHaveBeenCalled();
  });
});
