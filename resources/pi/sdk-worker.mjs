// Standalone Node child. Do not import Pi into Electron or dispatch the CLI entry point.
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PI_SDK_COMPATIBLE_VERSION, SDK_HINT as MODE_HINT } from './sdk-version.mjs';
import { withSdkMcpUi } from './sdk-mcp-ui.mjs';

const PACKAGE = '@earendil-works/pi-coding-agent';
const approvalsPath = fileURLToPath(new URL('./vocs-code-approvals.ts', import.meta.url));
const deadline = () => AbortSignal.timeout(15_000);
const CATALOG_DISABLED_BUILTINS = ['codemode', 'tool-search', 'mcp'];

class StartupError extends Error {}

// vstack's installer and the vfeature playbook put this same builder watcher in Pi profiles. Pi
// keeps both copies and reports each shared tool as a conflict; let the profile copy win.
const BUNDLED_WATCHER = /[\\/]vfeature[\\/]pi[\\/]builder-wake\.ts$/;
const WATCHER_CONFLICT = /^Tool "builder_(?:un)?watch" conflicts with (.+)$/;

function yieldBundledWatcher(result, extensionPaths) {
  const bundled = extensionPaths.find((file) => BUNDLED_WATCHER.test(file));
  if (!bundled) return result;
  const key = (file) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));
  const isBundled = (file) => typeof file === 'string' && key(file) === key(bundled);
  const conflicts = result.errors.filter(({ path: file, error }) => {
    const owner = WATCHER_CONFLICT.exec(error)?.[1];
    return owner !== undefined && (isBundled(file) || isBundled(owner));
  });
  if (!conflicts.length) return result;
  const extensions = result.extensions.filter((extension) => !isBundled(extension.path) && !isBundled(extension.resolvedPath));
  // Yield only to exactly one remaining copy that owns both tools. Two other watchers still conflict,
  // and a partial one would leave the session with half the watcher.
  const owners = (tool) => extensions.filter((extension) => extension.tools?.has?.(tool));
  const [watch, unwatch] = [owners('builder_watch'), owners('builder_unwatch')];
  if (watch.length !== 1 || unwatch.length !== 1 || watch[0] !== unwatch[0]) return result;
  return { ...result, extensions, errors: result.errors.filter((error) => !conflicts.includes(error)) };
}

// The read-only context observer is optional: if the host asked for it and it fails to load,
// start without it rather than refuse the session. Every other extension keeps the fatal rule.
const CONTEXT_OBSERVER = /[\\/]vocs-code-context\.ts$/;

function dropFailedObserver(result, extensionPaths) {
  const requested = extensionPaths.find((file) => CONTEXT_OBSERVER.test(file));
  if (!requested) return result;
  const key = (file) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));
  const isObserver = (file) => typeof file === 'string' && key(file) === key(requested);
  const failed = result.errors.filter(({ path: file }) => isObserver(file));
  if (!failed.length) return result;
  return {
    ...result,
    extensions: result.extensions.filter((extension) => !isObserver(extension.path) && !isObserver(extension.resolvedPath)),
    errors: result.errors.filter((error) => !failed.includes(error)),
  };
}

async function loadPi(root) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new StartupError(`Pi SDK mode requires Node.js 22.19 or later. Update Node and restart Vocs Code. ${MODE_HINT}`);
  }
  try {
    if (!path.isAbsolute(root)) throw new Error();
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (manifest.name !== PACKAGE || manifest.version !== PI_SDK_COMPATIBLE_VERSION ||
        manifest.exports?.['.']?.import !== './dist/index.js') throw new Error();
    const canonicalRoot = await realpath(root);
    const load = async (entry) => {
      const filename = path.join(canonicalRoot, entry);
      if (await realpath(filename) !== filename) throw new Error();
      return import(pathToFileURL(filename).href);
    };
    // Check Pi's private modules before discovering any resources. In particular, don't
    // replace a missing trust resolver with SDK defaults: SettingsManager trusts the project.
    const [sdk, trust, output, http, { builtInExtensions }] = await Promise.all([
      load('dist/index.js'), load('dist/core/project-trust.js'),
      load('dist/core/output-guard.js'), load('dist/core/http-dispatcher.js'), load('dist/extensions/index.js'),
    ]);
    if (sdk.VERSION !== PI_SDK_COMPATIBLE_VERSION || [sdk.getAgentDir, sdk.SettingsManager?.create,
      sdk.SessionManager?.create, sdk.SessionManager?.open, sdk.createAgentSessionServices,
      sdk.createAgentSessionFromServices, sdk.createAgentSessionRuntime, sdk.runRpcMode,
      sdk.initTheme, sdk.ProjectTrustStore, sdk.resolveCliModel, sdk.resolveModelScopeWithDiagnostics,
      trust.resolveProjectTrusted, output.takeOverStdout, output.writeRawStdout, output.flushRawStdout,
      http.applyHttpProxySettings, http.configureHttpDispatcher].some((fn) => typeof fn !== 'function')) throw new Error();
    // Review the CLI's exact descriptor contract with every version pin.
    const expected = new Set(['llama.cpp', ...CATALOG_DISABLED_BUILTINS]);
    if (!Array.isArray(builtInExtensions) || builtInExtensions.length !== expected.size) throw new Error();
    for (const entry of builtInExtensions) {
      if (!expected.delete(entry?.name)) throw new Error();
      const keys = entry.name === 'llama.cpp' ? ['name', 'factory', 'builtin'] : ['name', 'factory', 'builtin', 'replaceable'];
      if (Reflect.ownKeys(entry).length !== keys.length || keys.some((key) => !Object.hasOwn(entry, key)) ||
          entry.builtin !== true || typeof entry.factory !== 'function' ||
          (entry.name !== 'llama.cpp' && entry.replaceable !== true)) throw new Error();
    }
    return { sdk, trust, output, http, builtInExtensions };
  } catch {
    throw new StartupError(`The selected installation does not provide the supported Pi ${PI_SDK_COMPATIBLE_VERSION} SDK. ${MODE_HINT}`);
  }
}

function launchRequest(text) {
  try {
    const request = JSON.parse(text);
    if ('appendSystemPrompt' in request) throw new Error();
    // A review takes no saved conversation, no other extension, no added prompt, and names its model.
    if (request.review !== undefined && (request.mode !== 'session' || !Array.isArray(request.review?.tools) || !request.review.tools.length ||
        !request.review.tools.every((tool) => typeof tool === 'string') || !request.model?.provider ||
        [request.sessionFile, request.extensionPaths, request.appendSystemPromptFiles].some((value) => value !== undefined))) throw new Error();
    if (request.mode === 'catalog' && request.appendSystemPromptFiles === undefined &&
        (request.supplement === undefined || (Array.isArray(request.supplement) && request.supplement.every((ref) =>
          typeof ref?.provider === 'string' && typeof ref.model === 'string')))) return request;
    if (request.mode === 'check' && request.appendSystemPromptFiles === undefined) return request;
    const absolute = (p) => typeof p === 'string' && path.isAbsolute(p);
    const absolutePaths = (paths) => paths === undefined || (Array.isArray(paths) && paths.every(absolute));
    if (request.mode === 'session' && absolute(request.sessionDir) &&
        (request.sessionFile === undefined || absolute(request.sessionFile)) &&
        absolutePaths(request.extensionPaths) && absolutePaths(request.appendSystemPromptFiles)) {
      return request;
    }
  } catch { /* Invalid host request. */ }
  throw new StartupError('Invalid Pi SDK launch request. Update Vocs Code.');
}

async function readAppendSystemPromptFiles(files) {
  const texts = [];
  for (const file of files) {
    try {
      if (!(await stat(file)).isFile()) throw new Error();
      texts.push(await readFile(file, 'utf8'));
    } catch {
      // Don't echo file paths or contents in startup diagnostics.
      throw new StartupError('A requested Pi system prompt file is missing, unreadable, or not a regular file. No prompt was accepted.');
    }
  }
  return texts;
}

function modelSummary({ provider, id, name, reasoning, input, cost, contextWindow, maxTokens, thinkingLevelMap }) {
  // Do not emit provider configuration, base URLs, auth, or request headers in the catalog.
  const publicCost = cost && { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
  return { provider, id, name, reasoning, input, cost: publicCost, contextWindow, maxTokens, thinkingLevelMap };
}

function resolveExactModel(sdk, modelRuntime, { provider, model: modelId }, thinkingLevel) {
  // An unlisted custom ID can be valid at launch, but a fuzzy match or another provider can't.
  const resolved = modelRuntime.getModel(provider, modelId) ?? sdk.resolveCliModel({
    cliProvider: provider, cliModel: modelId, cliThinking: thinkingLevel, modelRuntime,
  }).model;
  return resolved?.provider === provider && resolved.id === modelId ? resolved : undefined;
}

/** The profile's settings without what names code or text to load, and in memory: a missing package isn't installed for a review, and nothing is written back. */
function reviewSettings(sdk, globalSettings) {
  const { packages: _packages, extensions: _extensions, skills: _skills, prompts: _prompts, themes: _themes, ...rest } = globalSettings.getGlobalSettings();
  return sdk.SettingsManager.inMemory(rest, { projectTrusted: false });
}

async function start() {
  const [, , root, text] = process.argv;
  const request = launchRequest(text);
  // Snapshot every requested file before loading any providers or accepting RPC input.
  const appendedPrompts = await readAppendSystemPromptFiles(request.appendSystemPromptFiles ?? []);
  // Match Pi's CLI/RPC process markers before loading Pi or any of its extensions.
  process.env.AI_AGENT = 'pi';
  process.env.PI_CODING_AGENT = 'true';
  const { sdk, trust, output, http, builtInExtensions } = await loadPi(root);
  // Install Pi's own guard *before* loading extensions. runRpcMode shares this guard and
  // writes protocol frames to the original stdout while ordinary writes go to stderr.
  process.stdout.write = originalStdout;
  output.takeOverStdout();
  if (request.mode === 'check') return; // Availability never loads profile or project code.

  const agentDir = path.resolve(sdk.getAgentDir());
  const startupCwd = process.cwd();
  const catalog = request.mode === 'catalog';
  const globalCwd = path.parse(agentDir).root;
  if (catalog) process.chdir(globalCwd);
  const globalSettings = sdk.SettingsManager.create(globalCwd, agentDir, { projectTrusted: false });
  http.applyHttpProxySettings(globalSettings.getGlobalSettings().httpProxy);
  http.configureHttpDispatcher(globalSettings.getHttpIdleTimeoutMs());

  const extensionPaths = catalog ? [] : [...new Set([approvalsPath, ...(request.extensionPaths ?? [])])];
  const requiredApprovals = catalog ? undefined : await realpath(approvalsPath).catch(() => {
    throw new StartupError('Vocs Code’s required Pi approvals extension is missing. No prompt was accepted. Reinstall Vocs Code.');
  });

  const trustStore = new sdk.ProjectTrustStore(agentDir);
  const createServices = async (cwd) => {
    const settingsManager = request.review ? reviewSettings(sdk, globalSettings) : sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    let trustResolved = false;
    // Asking about trust loads the profile's extensions first. A review trusts nothing, so it never asks.
    const reloadOptions = catalog || request.review ? undefined : {
      resolveProjectTrust: async ({ extensionsResult }) => {
        trustResolved = true;
        // Pi owns headless precedence: unprotected cwd, then pre-trust global/explicit
        // hooks (including remember), then the nearest saved decision, then global policy.
        return trust.resolveProjectTrusted({
          cwd, trustStore, extensionsResult,
          defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
          projectTrustContext: {
            cwd, mode: 'rpc', hasUI: false,
            ui: { select: async () => undefined, confirm: async () => false, input: async () => undefined, notify: () => {} },
          },
        });
      },
    };
    const services = await sdk.createAgentSessionServices({
      cwd, agentDir, settingsManager, modelRuntimeSignal: deadline(), resourceLoaderReloadOptions: reloadOptions,
      resourceLoaderOptions: {
        // The CLI passes these to the loader; the SDK does not install them by default.
        extensionFactories: request.review ? [] : builtInExtensions.map((entry) => !catalog && entry.name === 'mcp'
          ? { ...entry, factory: withSdkMcpUi(entry.factory) }
          : entry),
        additionalExtensionPaths: extensionPaths,
        // Child processes can write to inherited stdout even when Pi guards JS writes.
        packageCommandOutput: 'capture',
        ...(request.review ? { noExtensions: true } : {}),
        ...(catalog || request.review ? {
          disabledBuiltinExtensions: CATALOG_DISABLED_BUILTINS,
          noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        } : {}),
        ...(appendedPrompts.length ? {
          // The override takes literal text; Pi's appendSystemPrompt input also interprets paths.
          appendSystemPromptOverride: () => [...appendedPrompts],
        } : {}),
        extensionsOverride: (loaded) => {
          const result = dropFailedObserver(yieldBundledWatcher(loaded, extensionPaths), extensionPaths);
          if (requiredApprovals && !result.extensions.some(({ path: extensionPath, handlers }) =>
            extensionPath === requiredApprovals && handlers.get('tool_call')?.length && handlers.get('session_start')?.length)) {
            throw new StartupError('Vocs Code’s required Pi approvals extension did not load. No prompt was accepted. Reinstall Vocs Code.');
          }
          if (request.review && result.extensions.length !== 1) {
            throw new StartupError('Pi loaded more than the app’s own limits for a reviewer. No prompt was accepted.');
          }
          if (result.errors.length) {
            throw new StartupError(`A Pi extension could not load. Check the Pi profile or required Vocs Code extensions. ${MODE_HINT}`);
          }
          return result;
        },
      },
    });
    if ((reloadOptions && !trustResolved) || services.diagnostics.some(({ type }) => type === 'error')) {
      throw new StartupError(`Pi could not initialize its resources or providers. ${MODE_HINT}`);
    }
    if (reloadOptions) {
      // Pi's RPC /reload otherwise reuses the previous trust bit. This also gates resources
      // added to a formerly empty .pi folder and honors trust changed since startup.
      const reload = services.resourceLoader.reload.bind(services.resourceLoader);
      services.resourceLoader.reload = () => reload(reloadOptions);
    }
    return services;
  };

  if (catalog) {
    const { modelRuntime } = await createServices(globalCwd);
    const models = await modelRuntime.getAvailable(undefined, { signal: deadline() });
    // The app may supplement an enabled provider only if Pi already lists it and startup can
    // resolve the exact candidate. This checks local routing, not upstream model availability.
    const providers = new Set(models.map(({ provider }) => provider));
    const launchable = request.supplement?.filter((ref) => providers.has(ref.provider) &&
      resolveExactModel(sdk, modelRuntime, ref)).map(({ provider, model }) => ({ provider, model }));
    // Catalog discovery can refresh credentials. Do not publish success or exit before Pi settles its writes.
    await modelRuntime.settleCredentialWrites();
    output.writeRawStdout(JSON.stringify({ models: models.map(modelSummary), launchable }) + '\n');
    await output.flushRawStdout();
    // This one-shot process is done even if a global extension left timers open.
    process.exit(0);
  }

  if (request.sessionFile && !(await stat(request.sessionFile).catch(() => undefined))?.isFile()) {
    throw new StartupError('The saved Pi session file is missing or not a file.');
  }
  const sessionManager = request.review ? sdk.SessionManager.inMemory(startupCwd) : request.sessionFile
    ? sdk.SessionManager.open(request.sessionFile, request.sessionDir)
    : sdk.SessionManager.create(startupCwd, request.sessionDir);
  const createRuntime = async ({ cwd, sessionManager: manager, sessionStartEvent }) => {
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new StartupError('The saved Pi session working directory is missing.');
    const services = await createServices(cwd);
    const { settingsManager, modelRuntime } = services;
    const patterns = request.review ? undefined : settingsManager.getEnabledModels();
    const scopedModels = patterns?.length
      ? (await sdk.resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: deadline() })).scopedModels
      : undefined;
    let model;
    let thinkingLevel = request.thinkingLevel;
    if (request.model) {
      const { provider, model: modelId } = request.model;
      // A picker selection is a concrete identity, not a CLI fuzzy pattern. Keep legacy bare
      // model references usable through Pi's resolver, but never change an explicit provider.
      if (provider) {
        model = resolveExactModel(sdk, modelRuntime, { provider, model: modelId }, thinkingLevel);
      } else {
        const selected = sdk.resolveCliModel({ cliModel: modelId, modelRuntime });
        model = selected.model;
        thinkingLevel ??= selected.thinkingLevel;
      }
      // Pi's prompt preflight also checks the provider directly if the auth snapshot is stale
      // after an extension registers it (including the built-in llama.cpp provider).
      if (!model || (!modelRuntime.hasConfiguredAuth(model.provider) &&
          !(await modelRuntime.checkAuth(model.provider, { signal: deadline() })))) {
        throw new StartupError('The selected Pi model is unavailable under its provider. Check Pi sign-in or choose another model.');
      }
    }
    const created = await sdk.createAgentSessionFromServices({
      services, sessionManager: manager, sessionStartEvent, model, thinkingLevel, scopedModels,
      excludeTools: request.excludeTools, ...(request.review ? { tools: request.review.tools } : {}),
    });
    if (!created.session.model) throw new StartupError('Pi has no available models. Sign in with Pi or configure a provider in the Pi profile.');
    if (thinkingLevel !== undefined) created.session.setThinkingLevel(created.session.thinkingLevel);
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
    cwd: sessionManager.getCwd(), agentDir, sessionManager,
  });
  const { settingsManager, modelRuntime } = runtime.services;
  http.configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
  sdk.initTheme(settingsManager.getTheme(), false);
  // As in Pi CLI RPC, let Pi refresh cached model catalogs without holding up its RPC handshake.
  void modelRuntime.refresh({ signal: deadline() }).catch(() => {});
  await sdk.runRpcMode(runtime);
}

// Guard even the SDK import. No arbitrary exception text is logged: model/provider errors can
// embed request configuration. Only our own actionable startup messages cross this boundary.
const originalStdout = process.stdout.write;
process.stdout.write = process.stderr.write.bind(process.stderr);
try {
  await start();
} catch (error) {
  const message = error instanceof StartupError ? error.message : `Pi SDK startup failed. Check the Pi profile and session paths. ${MODE_HINT}`;
  // A failed extension may have left timers behind. Do not leave a failed startup alive.
  process.stderr.write(`${message}\n`, () => process.exit(1));
}
