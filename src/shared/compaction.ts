import type { AutoCompactionThreshold, UsageTotals } from './types';

export const AUTO_COMPACTION_PRESETS: readonly { value: AutoCompactionThreshold; label: string }[] = [
  { value: '50%', label: '50% of context window' },
  { value: '75%', label: '75% of context window' },
  { value: '90%', label: '90% of context window' },
  { value: '100k', label: '100k tokens' },
  { value: '150k', label: '150k tokens' },
  { value: '200k', label: '200k tokens' },
  { value: '250k', label: '250k tokens' },
  { value: '300k', label: '300k tokens' },
  { value: '500k', label: '500k tokens' },
  { value: '750k', label: '750k tokens' },
  { value: '1m', label: '1M tokens' }
];

const AUTO_COMPACTION_VALUES = new Set<string>(AUTO_COMPACTION_PRESETS.map((p) => p.value));
const ABSOLUTE_THRESHOLDS: Partial<Record<AutoCompactionThreshold, number>> = {
  '100k': 100_000,
  '150k': 150_000,
  '200k': 200_000,
  '250k': 250_000,
  '300k': 300_000,
  '500k': 500_000,
  '750k': 750_000,
  '1m': 1_000_000
};

export function isAutoCompactionThreshold(value: unknown): value is AutoCompactionThreshold {
  return typeof value === 'string' && AUTO_COMPACTION_VALUES.has(value);
}

/** Token count represented by a preset, or undefined when percentage metadata is unavailable. */
export function autoCompactionTokenThreshold(
  threshold: AutoCompactionThreshold,
  usage: Pick<UsageTotals, 'contextWindow'>
): number | undefined {
  const absolute = ABSOLUTE_THRESHOLDS[threshold];
  if (absolute) return absolute;
  const contextWindow = usage.contextWindow;
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  return contextWindow * (Number.parseInt(threshold, 10) / 100);
}

/** True at the first reported safe boundary on or above the selected context threshold. */
export function hasReachedAutoCompactionThreshold(
  threshold: AutoCompactionThreshold,
  usage: Pick<UsageTotals, 'contextTokens' | 'contextWindow'>
): boolean {
  const used = usage.contextTokens;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return false;
  const limit = autoCompactionTokenThreshold(threshold, usage);
  return limit !== undefined && used >= limit;
}

export function autoCompactionThresholdLabel(threshold: AutoCompactionThreshold): string {
  return AUTO_COMPACTION_PRESETS.find((p) => p.value === threshold)?.label ?? threshold;
}

export interface ContextWindowUsage {
  /** Tokens currently occupying the context window. */
  used: number;
  /** Maximum token capacity of the active model's context window. */
  limit: number;
  /** Raw fill ratio (`used / limit`), which may exceed 1 if reported over limit. */
  ratio: number;
  /** Ratio clamped to [0, 1] for progress bars and meters. */
  clampedRatio: number;
  /** Rounded integer percentage clamped to [0, 100] for compact indicators. */
  percent: number;
}

/**
 * Normalizes a session's reported context occupancy against its context window so every UI surface
 * (right panel, composer ring, composer menu, analytics) agrees on visibility, clamping and rounding.
 */
export function contextWindowUsage(
  usage: Pick<UsageTotals, 'contextTokens' | 'contextWindow'> | undefined
): ContextWindowUsage | null {
  const used = usage?.contextTokens;
  const limit = usage?.contextWindow;
  if (typeof used !== 'number' || !Number.isFinite(used) || used <= 0) return null;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return null;
  const ratio = used / limit;
  const clampedRatio = Math.min(1, ratio);
  return { used, limit, ratio, clampedRatio, percent: Math.min(100, Math.round(clampedRatio * 100)) };
}

/**
 * Drops a persisted Claude `contextTokens` value that is provably impossible for a single request
 * (`contextTokens > contextWindow`), left on disk by earlier builds that stored Claude's multi-call
 * turn sum (`result.usage`) as the context window size. Returns true when modified.
 */
export function sanitizePersistedContextUsage(harness: string | undefined, usage: UsageTotals | undefined): boolean {
  if (harness !== 'claude' || !usage) return false;
  const { contextTokens, contextWindow } = usage;
  if (
    typeof contextTokens === 'number' &&
    typeof contextWindow === 'number' &&
    Number.isFinite(contextTokens) &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextTokens > contextWindow
  ) {
    delete usage.contextTokens;
    return true;
  }
  return false;
}
