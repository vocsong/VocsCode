/** Vocs Harness's model names and catalog. Free of runtime imports, because `runtime.ts` reads the catalog too. */
import { z } from 'zod';
import { isEffortLevel } from '../../shared/harness-meta';
import type { ModelInfo, ModelRef } from '../../shared/types';

/** vh names a model `provider/id`. Only the first slash separates: OpenRouter ids contain more. */
export function decodeVocsHarnessModel(value: string): ModelRef | null {
  const slash = value.indexOf('/');
  return slash > 0 && slash < value.length - 1 ? { provider: value.slice(0, slash), model: value.slice(slash + 1) } : null;
}

const catalogSchema = z.array(z.object({
  model: z.string(),
  name: z.string().nullish(),
  context: z.number().positive().nullish(),
  maxOutput: z.number().positive().nullish(),
  price: z.object({ input: z.number(), output: z.number() }).nullish(),
  images: z.boolean().nullish(),
  efforts: z.array(z.string()).nullish(),
  defaultEffort: z.string().nullish(),
  ready: z.boolean()
}));

/** The models `vh models --json` has credentials for. */
export function parseVocsHarnessModels(json: string): ModelInfo[] {
  return catalogSchema.parse(JSON.parse(json)).flatMap((row): ModelInfo[] => {
    const ref = row.ready ? decodeVocsHarnessModel(row.model) : null;
    if (!ref) return [];
    const efforts = row.efforts?.filter(isEffortLevel);
    return [{
      id: ref.model,
      provider: ref.provider,
      displayName: row.name || ref.model,
      contextWindow: row.context ?? undefined,
      maxOutputTokens: row.maxOutput ?? undefined,
      supportsImages: row.images ?? undefined,
      supportsReasoning: efforts ? efforts.length > 0 : undefined,
      supportedEfforts: efforts,
      defaultEffort: isEffortLevel(row.defaultEffort) ? row.defaultEffort : undefined,
      pricing: row.price ?? undefined
    }];
  });
}
