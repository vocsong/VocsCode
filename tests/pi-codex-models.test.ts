/**
 * Codex new models appearing and working in Pi harnesses (CLI & SDK):
 * - Maps live Codex models (`openai` -> `openai-codex`) into Pi's catalog only when Pi already
 *   exposes the `openai-codex` provider.
 * - Inherits Pi's `openai-codex` context window when Codex's `model/list` omits it.
 * - Registers supplemental models onto existing Pi providers inside `vocs-code-models.ts` so both
 *   session launch and mid-session `set_model` switches succeed without fabricating providers.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { writePiSupplementalModels } from '../src/main/harness/pi-launch';
import { codexModelsForPi, mergePiCatalog, piCatalogSupplement } from '../src/main/models/pi-catalog';
import { emptyUsage } from '../src/main/models/static-models';
import { defaultSettings } from '../src/main/settings';
import type { ModelInfo, SessionMeta } from '../src/shared/types';
import vocsCodeModels, { PI_MODELS_SYNC_COMMAND, PI_MODELS_SYNC_MARKER, registerSupplementalModels } from '../resources/pi/vocs-code-models';
import { makeTestHarnessContext } from './support/harness-context';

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

  it.each([
    { nonce: 'nonce-123', file: 'models.json', ready: true },
    { nonce: undefined, file: 'models.json', ready: false },
    { nonce: 'nonce-123', file: undefined, ready: false },
    { nonce: undefined, file: undefined, ready: false }
  ])('announces models ready=$ready for nonce=$nonce and file=$file', ({ nonce, file, ready }) => {
    const notify = vi.fn();
    startModelsExtension(nonce, file, notify);
    expect(notify).toHaveBeenCalledWith(
      'VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce, capability: 'models', ready }),
      'info'
    );
  });
});

function startModelsExtension(nonce: string | undefined, file: string | undefined, notify: (message: string) => void) {
  vi.stubEnv('VOCS_CODE_PI_NONCE', nonce);
  vi.stubEnv('VOCS_CODE_PI_MODELS_FILE', file);
  try {
    let start: (() => void) | undefined;
    vocsCodeModels({
      on: (event, handler) => {
        if (event === 'session_start') start = () => handler({}, { modelRegistry: { getAll: () => [] }, ui: { notify } });
      },
      registerProvider: vi.fn(),
      registerCommand: vi.fn()
    });
    start?.();
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('PiAdapter supplemental model sync guards', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  async function makeAdapter(opts: {
    ready?: boolean;
    busy?: boolean;
    commands?: Array<{ name: string; source: string }>;
    mode?: 'cli' | 'sdk';
  }) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-sync-guard-'));
    dirs.push(dir);
    const modelsFile = path.join(dir, 'supplemental-models.json');
    const meta = { config: { harness: 'pi', permissionMode: 'ask' }, usage: emptyUsage(), cwd: dir, harnessRef: {}, queued: 0 } as SessionMeta;
    const ctx = makeTestHarnessContext({
      session: () => meta,
      settings: () => defaultSettings(),
      cachedCodexModels: async () => liveCodex,
      updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch),
      log: () => {}
    });
    const adapter = new PiAdapter(ctx);
    const sentPrompts: string[] = [];
    let synced = false;
    const internal = adapter as unknown as {
      child: unknown;
      modelsFile: string | null;
      extensionNonce: string | null;
      runtimeMode: 'cli' | 'sdk';
      _busy: boolean;
      pendingInputs: number;
      turnFinishing: Promise<void> | null;
      request(type: string, extra?: Record<string, unknown>): Promise<unknown>;
      handleExtensionNotification(message: string): boolean;
    };
    internal.child = {};
    internal.modelsFile = modelsFile;
    internal.extensionNonce = 'nonce-guard';
    internal.runtimeMode = opts.mode ?? 'cli';
    internal._busy = opts.busy ?? false;
    const notify = (message: string) => internal.handleExtensionNotification(message);
    startModelsExtension(internal.extensionNonce, modelsFile, notify);
    if (opts.ready === false) startModelsExtension(internal.extensionNonce, undefined, notify);
    internal.request = async (type, extra) => {
      if (type === 'get_commands') return { commands: opts.commands ?? [{ name: PI_MODELS_SYNC_COMMAND, source: 'extension' }] };
      if (type === 'set_model') {
        if (!synced) throw new Error('Model not found: openai-codex/gpt-6.3-astra');
        return {};
      }
      if (type === 'prompt') {
        const msg = String(extra?.message ?? '');
        sentPrompts.push(msg);
        const raw = msg.slice(msg.indexOf('{'));
        const req = JSON.parse(raw) as { nonce: string; requestId: string };
        synced = true;
        internal.handleExtensionNotification(
          PI_MODELS_SYNC_MARKER + JSON.stringify({ version: 1, nonce: req.nonce, requestId: req.requestId, ok: true })
        );
        return {};
      }
      return {};
    };
    return { adapter, ctx, modelsFile, sentPrompts, internal };
  }

  it.each(['pending input', 'finishing turn', 'input during command lookup'])('skips sync with %s', async (state) => {
    const { adapter, internal, sentPrompts } = await makeAdapter({});
    if (state === 'pending input') internal.pendingInputs = 1;
    else if (state === 'finishing turn') internal.turnFinishing = new Promise<void>(() => {});
    else {
      const request = internal.request;
      internal.request = (type, extra) => {
        if (type === 'get_commands') internal.pendingInputs = 1;
        return request(type, extra);
      };
    }
    await expect(adapter.setModel({ provider: 'openai-codex', model: 'gpt-6.3-astra' })).rejects.toThrow(/Model not found/);
    expect(sentPrompts).toEqual([]);
  });

  it('never sends a prompt when models capability is missing, when busy, when another extension clashes, or for unlisted typos', async () => {
    const noCap = await makeAdapter({ ready: false });
    await expect(noCap.adapter.setModel({ provider: 'openai-codex', model: 'gpt-6.3-astra' })).rejects.toThrow(/Model not found/);
    expect(noCap.sentPrompts).toEqual([]);

    const busy = await makeAdapter({ busy: true });
    await expect(busy.adapter.setModel({ provider: 'openai-codex', model: 'gpt-6.3-astra' })).rejects.toThrow(/Model not found/);
    expect(busy.sentPrompts).toEqual([]);

    const clashing = await makeAdapter({
      commands: [
        { name: PI_MODELS_SYNC_COMMAND, source: 'extension' },
        { name: `${PI_MODELS_SYNC_COMMAND}:1`, source: 'extension' }
      ]
    });
    await expect(clashing.adapter.setModel({ provider: 'openai-codex', model: 'gpt-6.3-astra' })).rejects.toThrow(/Model not found/);
    expect(clashing.sentPrompts).toEqual([]);

    const typo = await makeAdapter({});
    await expect(typo.adapter.setModel({ provider: 'openai-codex', model: 'gpt-typo-999' })).rejects.toThrow(/Model not found/);
    expect(typo.sentPrompts).toEqual([]);
  });

  it('syncs and switches to a trusted live Codex supplement when models capability and command ownership are confirmed', async () => {
    const ok = await makeAdapter({});
    await ok.adapter.setModel({ provider: 'openai-codex', model: 'gpt-6.3-astra' });
    expect(ok.sentPrompts).toHaveLength(1);
    expect(ok.sentPrompts[0]).toContain(`/${PI_MODELS_SYNC_COMMAND}`);
  });

  it('writes only Codex supplements in SDK mode so unvalidated static app-provider models are not injected', async () => {
    const { ctx, modelsFile } = await makeAdapter({ mode: 'sdk' });
    const entries = await writePiSupplementalModels(ctx, modelsFile, 'sdk', liveCodex);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.provider === 'openai-codex')).toBe(true);
    expect(entries.some((e) => e.id === 'gpt-6.3-astra')).toBe(true);
  });
});
