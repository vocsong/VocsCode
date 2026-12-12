/**
 * Codex new models appearing and working in Pi harnesses (CLI & SDK):
 * - Maps live Codex models (`openai` -> `openai-codex`) into Pi's catalog only when Pi already
 *   exposes the `openai-codex` provider.
 * - Inherits Pi's `openai-codex` context window when Codex's `model/list` omits it.
 * - Registers supplemental models onto existing Pi providers inside `vocs-code-models.ts` so both
 *   session launch and mid-session `set_model` switches succeed without fabricating providers.
 */
import { describe, expect, it, vi } from 'vitest';
import { codexModelsForPi, mergePiCatalog, piCatalogSupplement } from '../src/main/models/pi-catalog';
import { defaultSettings } from '../src/main/settings';
import type { ModelInfo } from '../src/shared/types';
import { registerSupplementalModels } from '../resources/pi/vocs-code-models';

const piNativeCodex: ModelInfo[] = [
  {
    id: 'gpt-6.2-sol',
    provider: 'openai-codex',
    displayName: 'GPT-6.2 Sol',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    supportsReasoning: true
  }
];

const liveCodex: ModelInfo[] = [
  {
    id: 'gpt-6.3-astra',
    provider: 'openai',
    displayName: 'GPT-6.3 Astra',
    description: 'Latest Codex model',
    supportsImages: true,
    supportsReasoning: true,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    isDefault: true
  },
  {
    id: 'gpt-6.2-sol',
    provider: 'openai',
    displayName: 'GPT-6.2 Sol (Codex)',
    supportsImages: true,
    supportsReasoning: true
  }
];

describe('codexModelsForPi & mergePiCatalog', () => {
  it('maps Codex openai models to openai-codex and surfaces new releases in Pi when openai-codex is available', () => {
    const extra = codexModelsForPi(liveCodex);
    expect(extra.map((m) => `${m.provider}/${m.id}`)).toContain('openai-codex/gpt-6.3-astra');
    // Live Codex isDefault must not hijack Pi's own default model choice.
    expect(extra.find((m) => m.id === 'gpt-6.3-astra')?.isDefault).toBeUndefined();

    const merged = mergePiCatalog(piNativeCodex, defaultSettings(), undefined, extra);
    const astra = merged.find((m) => m.provider === 'openai-codex' && m.id === 'gpt-6.3-astra');
    expect(astra).toBeDefined();
    expect(astra?.displayName).toBe('GPT-6.3 Astra');
    // Inherit Pi's openai-codex context window & output cap when Codex model/list omitted them.
    expect(astra?.contextWindow).toBe(272_000);
    expect(astra?.maxOutputTokens).toBe(128_000);
    // Keep Pi's own entry when both list the same id.
    expect(merged.filter((m) => m.provider === 'openai-codex' && m.id === 'gpt-6.2-sol')).toHaveLength(1);
    expect(merged.find((m) => m.id === 'gpt-6.2-sol')?.displayName).toBe('GPT-6.2 Sol');
  });

  it('never adds openai-codex models when Pi does not list openai-codex as an available provider', () => {
    const nativeWithoutCodex: ModelInfo[] = [{ id: 'claude-opus-5', provider: 'anthropic', displayName: 'Claude Opus 5' }];
    const merged = mergePiCatalog(nativeWithoutCodex, defaultSettings(), undefined, codexModelsForPi(liveCodex));
    expect(merged.some((m) => m.provider === 'openai-codex')).toBe(false);
  });

  it('respects the SDK launchable set when merging Codex models into Pi SDK', () => {
    const extra = codexModelsForPi(liveCodex);
    const launchable = new Set(['openai-codex/gpt-6.3-astra']);
    const merged = mergePiCatalog(piNativeCodex, defaultSettings(), launchable, extra);
    expect(merged.some((m) => m.provider === 'openai-codex' && m.id === 'gpt-6.3-astra')).toBe(true);
    // Any static Codex model not confirmed launchable stays out.
    expect(merged.some((m) => m.provider === 'openai-codex' && m.id === 'gpt-5.6-luna')).toBe(false);
  });

  it('includes live Codex models in piCatalogSupplement without duplicating ids', () => {
    const supplement = piCatalogSupplement(defaultSettings(), codexModelsForPi(liveCodex));
    const astraRows = supplement.filter((m) => m.provider === 'openai-codex' && m.id === 'gpt-6.3-astra');
    expect(astraRows).toHaveLength(1);
  });
});

describe('vocs-code-models Pi extension registration', () => {
  it('registers missing supplemental models onto an existing Pi provider while preserving built-in models', () => {
    const registerProvider = vi.fn();
    const existing = [
      {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        baseUrl: 'https://chatgpt.com/backend-api',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
        contextWindow: 272_000,
        maxTokens: 128_000
      }
    ];
    const added = registerSupplementalModels(
      { registerProvider },
      { getAll: () => existing },
      [
        { provider: 'openai-codex', id: 'gpt-6.2-sol', displayName: 'Duplicate' },
        { provider: 'openai-codex', id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', supportsImages: true, supportsReasoning: true },
        { provider: 'unregistered-provider', id: 'ghost-1', displayName: 'Ghost' }
      ]
    );
    expect(added).toBe(1);
    expect(registerProvider).toHaveBeenCalledTimes(1);
    const [providerId, config] = registerProvider.mock.calls[0] as [string, { baseUrl: string; api: string; models: Record<string, unknown>[] }];
    expect(providerId).toBe('openai-codex');
    expect(config.baseUrl).toBe('https://chatgpt.com/backend-api');
    expect(config.api).toBe('openai-codex-responses');
    expect(config.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra']);
    expect(config.models[1]).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 272_000,
      maxTokens: 128_000
    });
  });

  it('does nothing when every supplemental model is already registered', () => {
    const registerProvider = vi.fn();
    const existing = [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' }];
    const added = registerSupplementalModels(
      { registerProvider },
      { getAll: () => existing },
      [{ provider: 'openai-codex', id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' }]
    );
    expect(added).toBe(0);
    expect(registerProvider).not.toHaveBeenCalled();
  });
});
