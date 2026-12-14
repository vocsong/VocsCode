/**
 * Registers host-supplemented models (such as newly released Codex models under `openai-codex`)
 * onto providers Pi already exposes, so both session startup and mid-session `set_model` switches
 * work without fabricating unknown providers or altering provider auth.
 */
import { readFileSync } from 'node:fs';

export const PI_MODELS_SYNC_COMMAND = 'vocs-code-sync-models';
export const PI_MODELS_SYNC_MARKER = 'VCODE_PI_MODELS_SYNC::';

export interface SupplementalModelEntry {
  provider: string;
  id: string;
  displayName?: string;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

interface PiModelLike {
  id: string;
  name?: string;
  provider: string;
  type?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

interface ModelRegistryLike {
  getAll(): PiModelLike[];
}

interface RegisterProviderPiLike {
  registerProvider(name: string, config: { baseUrl?: string; api?: string; models: PiModelLike[] }): void;
}

interface ContextLike {
  modelRegistry?: ModelRegistryLike;
  ui: { notify(message: string, type?: string): void };
}

interface PiLike extends RegisterProviderPiLike {
  on(event: string, handler: (event: Record<string, unknown>, ctx: ContextLike) => unknown): void;
  registerCommand(name: string, command: { description: string; handler(args: string, ctx: ContextLike): Promise<void> | void }): void;
}

/**
 * Merges `entries` into Pi's existing providers via `pi.registerProvider`. Only providers Pi
 * already knows are extended, existing models are preserved verbatim, and already-present ids are
 * never overwritten. Returns the number of newly added models.
 */
export function registerSupplementalModels(
  pi: RegisterProviderPiLike,
  modelRegistry: ModelRegistryLike | undefined,
  entries: readonly SupplementalModelEntry[]
): number {
  if (!modelRegistry || typeof modelRegistry.getAll !== 'function' || !entries.length) return 0;
  const all = modelRegistry.getAll();
  if (!Array.isArray(all) || !all.length) return 0;

  const byProvider = new Map<string, SupplementalModelEntry[]>();
  for (const entry of entries) {
    if (!entry || typeof entry.provider !== 'string' || typeof entry.id !== 'string' || !entry.provider || !entry.id) continue;
    const list = byProvider.get(entry.provider) ?? [];
    list.push(entry);
    byProvider.set(entry.provider, list);
  }

  let addedCount = 0;
  for (const [provider, candidates] of byProvider) {
    const existing = all.filter((m) => m && m.provider === provider);
    if (!existing.length) continue;
    const existingIds = new Set(existing.map((m) => m.id));
    const missing: SupplementalModelEntry[] = [];
    for (const entry of candidates) {
      if (existingIds.has(entry.id)) continue;
      existingIds.add(entry.id);
      missing.push(entry);
    }
    if (!missing.length) continue;

    // Clone metadata from the newest/last chat model on this provider that carries api + baseUrl.
    const chatModels = existing.filter((m) => (!m.type || m.type === 'chat') && typeof m.api === 'string' && typeof m.baseUrl === 'string');
    const base = chatModels[chatModels.length - 1] ?? existing.find((m) => typeof m.api === 'string' && typeof m.baseUrl === 'string');
    if (!base) continue;

    const added = missing.map((entry): PiModelLike => {
      const cloned: PiModelLike = {
        ...base,
        id: entry.id,
        name: entry.displayName || entry.id
      };
      if (typeof entry.supportsImages === 'boolean') cloned.input = entry.supportsImages ? ['text', 'image'] : ['text'];
      if (typeof entry.supportsReasoning === 'boolean') cloned.reasoning = entry.supportsReasoning;
      if (typeof entry.contextWindow === 'number' && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0) {
        cloned.contextWindow = entry.contextWindow;
      }
      if (typeof entry.maxOutputTokens === 'number' && Number.isFinite(entry.maxOutputTokens) && entry.maxOutputTokens > 0) {
        cloned.maxTokens = entry.maxOutputTokens;
      }
      if (entry.pricing) {
        cloned.cost = {
          input: entry.pricing.input,
          output: entry.pricing.output,
          cacheRead: entry.pricing.cacheRead ?? 0,
          cacheWrite: entry.pricing.cacheWrite ?? 0
        };
      }
      return cloned;
    });

    pi.registerProvider(provider, { baseUrl: base.baseUrl, api: base.api, models: [...existing, ...added] });
    addedCount += added.length;
  }

  return addedCount;
}

function readModelsFile(file: string | undefined): SupplementalModelEntry[] {
  if (!file) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as SupplementalModelEntry[]) : [];
  } catch {
    return [];
  }
}

export default function vocsCodeModels(pi: PiLike): void {
  const nonce = process.env.VOCS_CODE_PI_NONCE;
  const sync = (ctx: ContextLike) => {
    try {
      registerSupplementalModels(pi, ctx.modelRegistry, readModelsFile(process.env.VOCS_CODE_PI_MODELS_FILE));
    } catch {
      // Supplemental model registration is best-effort; never fail session startup or a turn.
    }
  };

  pi.on('session_start', (_event, ctx) => {
    const ready = Boolean(nonce && process.env.VOCS_CODE_PI_MODELS_FILE);
    ctx.ui.notify('VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce, capability: 'models', ready }), 'info');
    if (ready) sync(ctx);
  });

  pi.registerCommand(PI_MODELS_SYNC_COMMAND, {
    description: 'Host-only supplemental model sync bridge',
    handler: (args, ctx) => {
      try {
        const req = JSON.parse(args) as Record<string, unknown>;
        if (!nonce || !req || req.nonce !== nonce || typeof req.requestId !== 'string' || !req.requestId) return;
        sync(ctx);
        ctx.ui.notify(
          PI_MODELS_SYNC_MARKER + JSON.stringify({ version: 1, nonce, requestId: req.requestId, ok: true }),
          'info'
        );
      } catch {
        /* ignore malformed bridge command */
      }
    }
  });
}
