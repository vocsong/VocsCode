import type { AppSettings, ModelInfo, PiRuntime } from '../../shared/types';
import { mergePiCatalog, piCatalogSupplement } from '../models/pi-catalog';
import { resolvePiSdkLaunch, piSdkEnv, piSdkStartupError, SDK_HINT, type PiSdkModelRef, type PiSdkRequest } from '../pi/sdk-runtime';
import { runCapture, type RuntimeResolver } from '../runtime';
import { piModelToInfo, type PiModel } from './pi-models';

export function selectPiRuntime(settings: Partial<AppSettings['pi']>, runtime: Pick<RuntimeResolver, 'resolve' | 'resource'>, choice?: PiRuntime) {
  if (choice === 'sdk') return { mode: 'sdk' as const, launch: (request: PiSdkRequest) => resolvePiSdkLaunch(runtime, request, settings.sdkPath) };
  const bin = runtime.resolve('pi');
  if (!bin) throw new Error('pi is not installed. Run `npm install -g @earendil-works/pi-coding-agent` or set the path in Settings.');
  return { mode: 'cli' as const, bin };
}

export async function discoverPiSdkModels(
  settings: AppSettings,
  runtime: RuntimeResolver,
  extraModels: readonly ModelInfo[] = []
): Promise<ModelInfo[]> {
  const supplement = piCatalogSupplement(settings, extraModels).map(({ provider, id }) => ({ provider, model: id }));
  const { command, args } = resolvePiSdkLaunch(runtime, { mode: 'catalog', supplement }, settings.pi.sdkPath);
  const result = await runCapture(command, args, { env: piSdkEnv(), timeoutMs: 45_000 });
  if (result.code !== 0 || result.truncated) throw piSdkStartupError(result.stderr);
  try {
    const data = JSON.parse(result.stdout) as { models: PiModel[]; launchable: PiSdkModelRef[] };
    return mergePiCatalog(
      data.models.map(piModelToInfo),
      settings,
      new Set(data.launchable.map(({ provider, model }) => `${provider}/${model}`)),
      extraModels
    );
  } catch {
    throw new Error(`Pi SDK did not return a valid model catalog. ${SDK_HINT}`);
  }
}
