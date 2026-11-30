import type { AppSettings, ModelInfo } from '../../shared/types';
import { mergePiCatalog, piCatalogSupplement } from '../models/pi-catalog';
import { resolvePiSdkLaunch, PI_SDK_EXTRA_ARGS_ERROR, piSdkEnv, piSdkStartupError, SDK_HINT, type PiSdkModelRef, type PiSdkRequest } from '../pi/sdk-runtime';
import { runCapture, type RuntimeResolver } from '../runtime';
import { PI_ENV_KEYS, listPiModels, piModelToInfo, type PiModel } from './pi-models';

export function selectPiRuntime(settings: AppSettings['pi'], runtime: Pick<RuntimeResolver, 'resolve' | 'resource'>) {
  if (settings.runtime === 'cli') {
    const bin = runtime.resolve('pi');
    if (!bin) throw new Error('Pi is not installed. Install Pi or set its path in Settings → Harnesses.');
    return { mode: 'cli' as const, bin };
  }
  if (settings.extraArgs?.length) {
    throw new Error(PI_SDK_EXTRA_ARGS_ERROR);
  }
  const bin = runtime.resolve('pi');
  const selected = { resolve: () => bin, resource: runtime.resource.bind(runtime) };
  return { mode: 'sdk' as const, launch: (request: PiSdkRequest) => resolvePiSdkLaunch(selected, request) };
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

export async function discoverPiModels(
  settings: AppSettings, runtime: RuntimeResolver, getApiKey: (id: string) => Promise<string | undefined>
): Promise<ModelInfo[]> {
  const selected = selectPiRuntime(settings.pi, runtime);
  if (selected.mode === 'cli') return mergePiCatalog(await listPiModels(selected.bin.path, await piProviderEnv(getApiKey)), settings);
  const supplement = piCatalogSupplement(settings).map(({ provider, id }) => ({ provider, model: id }));
  const { command, args } = selected.launch({ mode: 'catalog', supplement });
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
