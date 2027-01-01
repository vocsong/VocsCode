import { accessSync, closeSync, constants, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RuntimeResolver } from '../runtime';
import type { PiSdkInstallStatus } from '../../shared/types';
import { piAgentDir } from '../harness-homes';
import { PI_SDK_COMPATIBLE_VERSION, SDK_HINT } from '../../../resources/pi/sdk-version.mjs';

export { PI_SDK_COMPATIBLE_VERSION, SDK_HINT };

const PACKAGE = '@earendil-works/pi-coding-agent';

export type PiSdkModelRef = { provider: string; model: string };

export type PiSdkRequest = { mode: 'check' } | {
  mode: 'catalog';
  /** Public app-bundled model IDs to check for exact resolution at launch, without inference. */
  supplement?: readonly PiSdkModelRef[];
} | {
  mode: 'session';
  sessionDir: string;
  sessionFile?: string;
  model?: { provider?: string; model: string };
  thinkingLevel?: string;
  /** Absolute, host-selected extension paths. The worker adds bundled approvals. */
  extensionPaths?: readonly string[];
  /** Absolute paths to private, host-selected UTF-8 files. The worker snapshots them in order before starting RPC. */
  appendSystemPromptFiles?: readonly string[];
  excludeTools?: readonly string[];
  /** A review: these tools, the bundled approvals extension, and nothing of the profile but its models and sign-in. */
  review?: { tools: readonly string[] };
};

function file(p: string, executable = false): boolean {
  try {
    if (executable) accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Match the relative JS target passed to Node by npm's generated .cmd shim, never run cmd.exe. */
export function piNpmShimTarget(shim: string): string | undefined {
  const targets = new Set(Array.from(shim.matchAll(/"%dp0%\\([^"%\r\n]+\.[cm]?js)"\s+%\*/gi), (match) => match[1]));
  if (targets.size !== 1) return undefined;
  const target = [...targets][0];
  return target && target.replaceAll('\\', '/');
}

function realCli(binary: string): string {
  if (/\.(cmd|bat)$/i.test(binary)) {
    // Never read a FIFO or device named like a shim: a blocking read would stall the main process.
    if (!file(binary)) throw new Error('Not an npm JavaScript shim');
    const target = piNpmShimTarget(readFileSync(binary, 'utf8'));
    if (!target) throw new Error('Not an npm JavaScript shim');
    return realpathSync(path.resolve(path.dirname(binary), target));
  }
  return realpathSync(binary);
}

function owningPackage(cli: string): string | undefined {
  // Bind the SDK to the executable's own manifest and declared bin target. Do not use npm root,
  // createRequire(), the Electron bundle or node_modules discovered from the project directory.
  for (let root = path.dirname(cli); ; root = path.dirname(root)) {
    const manifestPath = path.join(root, 'package.json');
    if (file(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (manifest.name !== PACKAGE) return undefined;
      const bin = manifest.bin?.pi;
      const entry = manifest.exports?.['.']?.import;
      return typeof bin === 'string' && path.resolve(root, bin) === cli &&
        entry === './dist/index.js' && file(path.join(root, entry)) ? root : undefined;
    }
    if (root === path.dirname(root)) return undefined;
  }
}

function nodeForPi(binary: string, cli: string): string | undefined {
  const windows = process.platform === 'win32';
  const name = windows ? 'node.exe' : 'node';
  if (windows && /\.(cmd|bat)$/i.test(binary)) {
    // npm's Windows shim prefers node.exe beside the shim over PATH.
    const sibling = path.join(path.dirname(binary), name);
    if (file(sibling, true)) return sibling;
  }
  if (!windows) {
    // The CLI bundle can be large; only read its shebang.
    const fd = openSync(cli, 'r');
    try {
      const prefix = Buffer.alloc(512);
      const bytes = readSync(fd, prefix, 0, prefix.length, 0);
      const line = prefix.toString('utf8', 0, bytes).split('\n', 1)[0];
      const absoluteNode = line?.match(/^#!\s*(\/[^\s]+\/node)\s*$/)?.[1];
      if (absoluteNode) return file(absoluteNode, true) ? absoluteNode : undefined;
    } finally {
      closeSync(fd);
    }
    // Version-manager installs (nvm/fnm/asdf/mise) place node alongside the pi bin entry.
    if (file(binary)) {
      const sibling = path.join(path.dirname(binary), name);
      if (file(sibling, true)) return sibling;
    }
  }
  // An external Node also works in packaged Electron: process.execPath points at the app there.
  for (const rawDir of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = windows ? rawDir.trim().replace(/^"|"$/g, '') : rawDir;
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    if (file(candidate, true)) return candidate;
  }
  return undefined;
}

type PiSdkRuntime = Pick<RuntimeResolver, 'resolve' | 'resource'> & { readonly runtimePaths?: { appRuntimeDir: string } };

/** The app installs the pinned SDK under its own prefix, so the Pi CLI in the runtime dir is untouched. */
export function managedPiSdkPrefix(appRuntimeDir: string): string {
  return path.join(appRuntimeDir, 'pi-sdk', PI_SDK_COMPATIBLE_VERSION);
}

/** Where `npm install -g --prefix <managedPiSdkPrefix>` puts the package on this platform. */
export function managedPiSdkPackage(appRuntimeDir: string): string {
  const prefix = managedPiSdkPrefix(appRuntimeDir);
  return process.platform === 'win32' ? path.join(prefix, 'node_modules', PACKAGE) : path.join(prefix, 'lib', 'node_modules', PACKAGE);
}

function managedPiSdk(appRuntimeDir: string | undefined): string | undefined {
  if (!appRuntimeDir) return undefined;
  const dir = managedPiSdkPackage(appRuntimeDir);
  if (!file(path.join(dir, 'package.json'))) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return manifest.name === PACKAGE && manifest.version === PI_SDK_COMPATIBLE_VERSION ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `pi` launcher npm wrote next to the app's own SDK install. Sign-in uses it when no Pi CLI is
 * on PATH, so installing only the SDK still leaves a way to run `/login` against the shared profile.
 */
export function managedPiExecutable(appRuntimeDir: string): string | undefined {
  if (!managedPiSdk(appRuntimeDir)) return undefined;
  const prefix = managedPiSdkPrefix(appRuntimeDir);
  const candidate = process.platform === 'win32' ? path.join(prefix, 'pi.cmd') : path.join(prefix, 'bin', 'pi');
  return file(candidate) ? candidate : undefined;
}

export type PiSdkSource = 'settings' | 'app-runtime' | 'pi';

/** Selection order: the Settings path, then the app's pinned install, then the Pi executable on PATH. */
function selectPiSdk(runtime: PiSdkRuntime, sdkPath?: string): { value: string; source: PiSdkSource } | undefined {
  const explicit = sdkPath?.trim();
  if (explicit) return { value: explicit, source: 'settings' };
  const managed = managedPiSdk(runtime.runtimePaths?.appRuntimeDir);
  if (managed) return { value: managed, source: 'app-runtime' };
  const binary = runtime.resolve('pi')?.path;
  return binary ? { value: binary, source: 'pi' } : undefined;
}

function piSdkRoot(selected: { value: string; source: PiSdkSource }): { root: string; cli: string } {
  const binary = selected.value;
  const invalid = `Cannot locate the SDK behind the selected Pi executable or package. ${SDK_HINT}`;
  let cli: string;
  let root: string | undefined;
  try {
    if (!path.isAbsolute(binary)) throw new Error('Pi path must be absolute');
    if (selected.source !== 'pi' && statSync(binary).isDirectory()) {
      const directory = realpathSync(binary);
      if (!file(path.join(directory, 'package.json'))) throw new Error(invalid);
      const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
      if (manifest.name !== PACKAGE || typeof manifest.bin?.pi !== 'string') throw new Error(invalid);
      cli = realpathSync(path.resolve(directory, manifest.bin.pi));
      root = owningPackage(cli);
      if (root !== directory) throw new Error(invalid);
    } else {
      cli = realCli(binary);
      root = owningPackage(cli);
    }
  } catch {
    throw new Error(invalid);
  }
  if (!root) throw new Error(invalid);
  return { root, cli };
}

/**
 * Which Pi SDK a session would load and whether its version is the one this build supports. Reads
 * manifests only; the worker still enforces the full contract (Node version, exports) at startup.
 */
export function piSdkStatus(runtime: PiSdkRuntime, sdkPath?: string): PiSdkInstallStatus {
  const selected = selectPiSdk(runtime, sdkPath);
  if (!selected) return { compatible: false, required: PI_SDK_COMPATIBLE_VERSION };
  try {
    const { root } = piSdkRoot(selected);
    const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    return {
      compatible: version === PI_SDK_COMPATIBLE_VERSION, required: PI_SDK_COMPATIBLE_VERSION, source: selected.source, path: root,
      ...(typeof version === 'string' ? { version } : {}),
      ...(selected.source === 'settings' ? { configured: selected.value } : {})
    };
  } catch {
    return {
      compatible: false, required: PI_SDK_COMPATIBLE_VERSION, source: selected.source, path: selected.value,
      ...(selected.source === 'settings' ? { configured: selected.value } : {})
    };
  }
}

export function resolvePiSdkLaunch(
  runtime: PiSdkRuntime,
  request: PiSdkRequest,
  sdkPath?: string,
): { command: string; args: string[] } {
  const promptFiles = 'appendSystemPromptFiles' in request ? request.appendSystemPromptFiles : undefined;
  if ('appendSystemPrompt' in request || (promptFiles !== undefined &&
      (request.mode !== 'session' || !Array.isArray(promptFiles) ||
        !promptFiles.every((file) => typeof file === 'string' && path.isAbsolute(file))))) {
    throw new Error('Pi SDK system prompt files must be passed as absolute paths, not inline instructions.');
  }
  const selected = selectPiSdk(runtime, sdkPath);
  if (!selected) throw new Error(`No Pi SDK installation was found. ${SDK_HINT}`);
  const binary = selected.value;
  const { root, cli } = piSdkRoot(selected);
  const nodeUnavailable = `Node.js is unavailable to the selected Pi installation. Install Node.js 22.19 or later and restart Vocs Code. ${SDK_HINT}`;
  let command: string | undefined;
  try { command = nodeForPi(binary, cli); } catch { throw new Error(nodeUnavailable); }
  if (!command) throw new Error(nodeUnavailable);
  const worker = runtime.resource('pi', 'sdk-worker.mjs');
  if (!path.isAbsolute(worker) || /(?:^|[\\/])[^\\/]+\.asar[\\/]/i.test(worker) || !file(worker)) {
    throw new Error('The packaged Pi SDK worker is missing. Reinstall Vocs Code.');
  }
  return { command, args: [worker, root, JSON.stringify(request)] };
}

const SDK_FAILURE = `Pi SDK failed to start. Check Node.js (22.19 or later), the Pi profile and the selected Pi installation. ${SDK_HINT}`;
// The standalone worker emits one of these fixed diagnostics as its final line on startup failure.
// Stderr is also writable by Pi and its extensions. Never forward arbitrary text or even a matched
// substring: return only a complete, host-owned message from this list.
const SDK_DIAGNOSTICS = [
  `Pi SDK mode requires Node.js 22.19 or later. Update Node and restart Vocs Code. ${SDK_HINT}`,
  `The selected installation does not provide the supported Pi ${PI_SDK_COMPATIBLE_VERSION} SDK. ${SDK_HINT}`,
  'Invalid Pi SDK launch request. Update Vocs Code.',
  'A requested Pi system prompt file is missing, unreadable, or not a regular file. No prompt was accepted.',
  'Vocs Code’s required Pi approvals extension is missing. No prompt was accepted. Reinstall Vocs Code.',
  'Vocs Code’s required Pi approvals extension did not load. No prompt was accepted. Reinstall Vocs Code.',
  'Pi loaded more than the app’s own limits for a reviewer. No prompt was accepted.',
  `A Pi extension could not load. Check the Pi profile or required Vocs Code extensions. ${SDK_HINT}`,
  `Pi could not initialize its resources or providers. ${SDK_HINT}`,
  'The saved Pi session file is missing or not a file.',
  'The saved Pi session working directory is missing.',
  'The selected Pi model is unavailable under its provider. Check Pi sign-in or choose another model.',
  'Pi has no available models. Sign in with Pi or configure a provider in the Pi profile.',
];

export function piSdkStartupError(stderr: string): Error {
  const lastLine = stderr.trimEnd().split(/\r?\n/).at(-1);
  return new Error(SDK_DIAGNOSTICS.find((message) => message === lastLine) ?? SDK_FAILURE);
}

/** Anchor the shared Pi profile before changing cwd. Only inherit env; never inject app provider keys. */
export function piSdkEnv(): NodeJS.ProcessEnv {
  const env = process.env;
  return { ...env, PI_CODING_AGENT_DIR: path.resolve(piAgentDir({ env })) };
}
