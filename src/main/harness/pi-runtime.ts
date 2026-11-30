import type { AppSettings, ModelInfo, PiRuntime } from '../../shared/types';
import { mergePiCatalog, piCatalogSupplement } from '../models/pi-catalog';
import { resolvePiSdkLaunch, piSdkEnv, piSdkStartupError, SDK_HINT, type PiSdkModelRef, type PiSdkRequest } from '../pi/sdk-runtime';
import { runCapture, type RuntimeResolver } from '../runtime';
import { PI_ENV_KEYS, piModelToInfo, type PiModel } from './pi-models';

export function selectPiRuntime(settings: Partial<AppSettings['pi']>, runtime: Pick<RuntimeResolver, 'resolve' | 'resource'>, choice?: PiRuntime) {
  if (choice === 'sdk') return { mode: 'sdk' as const, launch: (request: PiSdkRequest) => resolvePiSdkLaunch(runtime, request, settings.sdkPath) };
  const bin = runtime.resolve('pi');
  if (!bin) throw new Error('pi is not installed. Run `npm install -g @earendil-works/pi-coding-agent` or set the path in Settings.');
  return { mode: 'cli' as const, bin };
}

export async function piProviderEnv(getApiKey: (id: string) => Promise<string | undefined>): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  for (const [id, name] of Object.entries(PI_ENV_KEYS)) {
    const inherited = process.platform === 'win32' ? Object.keys(env).find((key) => key.toUpperCase() === name) ?? name : name;
    if (!env[inherited]) {
      const key = await getApiKey(id);
      if (key) env[inherited] = key;
    }
  }
  return env;
}

export async function discoverPiSdkModels(
  settings: AppSettings, runtime: RuntimeResolver, getApiKey: (id: string) => Promise<string | undefined>
): Promise<ModelInfo[]> {
  const supplement = piCatalogSupplement(settings).map(({ provider, id }) => ({ provider, model: id }));
  const { command, args } = resolvePiSdkLaunch(runtime, { mode: 'catalog', supplement }, settings.pi.sdkPath);
  const result = await runCapture(command, args, { env: piSdkEnv(await piProviderEnv(getApiKey)), timeoutMs: 45_000 });
  if (result.code !== 0 || result.truncated) throw piSdkStartupError(result.stderr);
  try {
    const data = JSON.parse(result.stdout) as { models: PiModel[]; launchable: PiSdkModelRef[] };
    return mergePiCatalog(data.models.map(piModelToInfo), settings,
      new Set(data.launchable.map(({ provider, model }) => `${provider}/${model}`)));
  } catch {
    throw new Error(`Pi SDK did not return a valid model catalog. ${SDK_HINT}`);
  }
}
