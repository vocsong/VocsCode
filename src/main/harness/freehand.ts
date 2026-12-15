import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { isEffortLevel } from '../../shared/harness-meta';
import type { HarnessAvailability, ModelInfo, ModelRef } from '../../shared/types';
import type { RuntimeResolver } from '../runtime';

const windows = process.platform === 'win32';
const requirements = windows ? 'WSL2 with a default Linux distribution, Python 3.10+ and python3-venv' : 'Python 3.10+ with venv';
const repair = `FreeHand requires ${requirements}. Check setup and install the managed runtime.`;
const run = promisify(execFile);

type Action = 'install' | 'login' | 'probe' | 'models' | 'acp';

/** Never resolve Python, the bridge or a user-provided CLI relative to the project. */
export function freehandLaunch(runtime: RuntimeResolver, action: Action, model?: ModelRef) {
  const dir = runtime.resource('freehand');
  const command = windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe') : 'python3';
  const args = windows ? ['--cd', dir, '--exec', '/usr/bin/python3', '-I', 'bridge.py'] : ['-I', path.join(dir, 'bridge.py')];
  args.push(action);
  if (action === 'acp' && model?.model) args.push(model.provider, model.model);
  return { command, args };
}

// Availability checks run at startup for every harness. Don't boot WSL until this profile opts in.
function marker(runtime: RuntimeResolver) {
  return path.join(runtime.runtimePaths.appRuntimeDir, 'freehand-0.1.5.installed');
}

async function invoke(runtime: RuntimeResolver, action: 'install' | 'probe' | 'models') {
  if (action !== 'install') await fs.access(marker(runtime));
  const { command, args } = freehandLaunch(runtime, action);
  const { stdout } = await run(command, args, {
    cwd: runtime.resource('freehand'), windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    timeout: action === 'install' ? 300_000 : action === 'probe' ? 15_000 : 45_000
  });
  return stdout;
}

export async function probeFreehand(runtime: RuntimeResolver): Promise<HarnessAvailability> {
  try {
    const status = z.object({ version: z.literal('0.1.5'), authenticated: z.boolean(), source: z.string() })
      .parse(JSON.parse(await invoke(runtime, 'probe')));
    return {
      available: true, version: status.version, source: 'app-runtime', authenticated: status.authenticated,
      authMethod: ['saved', 'environment'].includes(status.source) ? 'api-key' : 'other',
      detail: `Managed Python runtime${windows ? ' in WSL2' : ''}. Connect ChatGPT or an API key in FreeHand.`
    };
  } catch {
    return { available: false, detail: repair };
  }
}

export async function installFreehand(runtime: RuntimeResolver) {
  try {
    await invoke(runtime, 'install');
    await fs.mkdir(marker(runtime), { recursive: true });
  } catch {
    // Never surface pip URLs, proxy credentials or provider output.
    return { ok: false, log: `Installation failed. Check access to PyPI. ${repair}` };
  }
  return (await probeFreehand(runtime)).available
    ? { ok: true, log: 'Installed FreeHand 0.1.5 in a private Python environment.' }
    : { ok: false, log: 'Installed FreeHand, but its startup check failed. Check your FreeHand configuration.' };
}

export async function freehandModels(runtime: RuntimeResolver): Promise<{ models: ModelInfo[]; error?: string }> {
  try {
    const rows = z.array(z.object({ id: z.string().min(1), provider: z.string().min(1), displayName: z.string(),
      supportedEfforts: z.array(z.string()).transform(levels => levels.filter(isEffortLevel)),
      isDefault: z.boolean(), contextWindow: z.number().positive().nullable() })).min(1).parse(JSON.parse(await invoke(runtime, 'models')));
    return { models: rows.map(row => ({ ...row, contextWindow: row.contextWindow ?? undefined })) };
  } catch {
    return { models: [], error: 'Could not list FreeHand models. Check the managed runtime and provider sign-in, then refresh.' };
  }
}
