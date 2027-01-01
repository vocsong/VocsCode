import { promises as fs, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { constants as osConstants, homedir, setPriority } from 'node:os';
import type { AppSettings, HarnessAvailability, HarnessBinarySource, HarnessId, HarnessUpdate } from '../shared/types';
import { ANTIGRAVITY_MIN_VERSION, npmInstallId, type NpmHarnessId } from '../shared/harness-setup';
import { ANTIGRAVITY_SIGN_IN_MESSAGE, checkAntigravityAccount } from './harness/antigravity';
import { probeFreehand } from './harness/freehand';
import { parseVocsHarnessModels } from './harness/vocs-harness-models';
import { readClaudeAuthStatus } from './harness/claude-auth-status';
import { killTree, quoteWin, spawnTool } from './harness/spawn';
import { exists } from './util/fs';
import { claudeConfigDir, piAgentDir } from './harness-homes';
import { CURSOR_SDK_REPAIR, cursorAccountDetected, loadCursorAuth } from './cursor-sign-in';
import { PI_SDK_COMPATIBLE_VERSION, managedPiSdkPrefix, piSdkStatus } from './pi/sdk-runtime';

/**
 * Discovers external harness binaries (claude, codex, pi, dsh, npx) on PATH, in the
 * app's private runtime dir, or bundled in node_modules (claude, codex).
 * Node-only so it can be unit-tested outside Electron.
 */

const isWin = process.platform === 'win32';

export interface RuntimePaths {
  /** Directory where the app installs harnesses on demand (npm --prefix). */
  appRuntimeDir: string;
  /** Project root in dev, resources path when packaged; used to locate bundled files. */
  resourcesDir: string;
  /** Root that contains node_modules with bundled SDK binaries. */
  appRoot: string;
}

export type ToolName = 'claude' | 'codex' | 'pi' | 'dsh' | 'npx' | 'gemini' | 'agy' | 'vh';

/**
 * Resolved PATH scans are memoized per command: one boot performs dozens of lookups (every git/gh
 * call plus one per harness probe) and each miss walks every PATH dir × every PATHEXT extension.
 * On Windows that is hundreds of synchronous stats per scan, which is seconds of frozen main
 * thread on a cold start. `clearWhichCache` drops the memo once a tool is installed mid-session.
 */
const whichCache = new Map<string, string | null>();
const whichPending = new Map<string, Promise<void>>();
let whichGeneration = 0;

export function clearWhichCache(): void {
  whichGeneration++;
  whichCache.clear();
  whichPending.clear();
}

const whichKey = (cmd: string, extraDirs: string[]): string => (extraDirs.length ? `${cmd}\u0000${extraDirs.join('\u0000')}` : cmd);

/**
 * The native executable an npm cmd-shim launches (`"%dp0%\node_modules\…\claude.exe" %*`), when it
 * exists. Claude Code's npm package ships a native binary behind its shim, so a global install is
 * launchable without the shim; a shim that runs a script under Node has no such target.
 */
export function cmdShimExecutable(shim: string): string | null {
  try {
    const target = /"%dp0%\\([^"%]+\.exe)"/i.exec(readFileSync(shim, 'utf8'))?.[1];
    if (!target) return null;
    const exe = path.join(path.dirname(shim), target);
    return statSync(exe).isFile() ? exe : null;
  } catch {
    return null;
  }
}

export function which(cmd: string, extraDirs: string[] = []): string | null {
  const key = whichKey(cmd, extraDirs);
  if (whichCache.has(key)) return whichCache.get(key) as string | null;
  const resolved = whichScan(cmd, extraDirs);
  whichCache.set(key, resolved);
  return resolved;
}

/**
 * Runs the scan `which` would run, without blocking the window, and keeps the answer for it. A
 * `which` call that comes first still scans for itself, so it never reads "not installed" early.
 */
export async function warmWhich(cmd: string, extraDirs: string[] = []): Promise<void> {
  const key = whichKey(cmd, extraDirs);
  if (whichCache.has(key)) return;
  let pending = whichPending.get(key);
  if (!pending) {
    const generation = whichGeneration;
    pending = whichScanAsync(cmd, extraDirs).then((resolved) => {
      // A clear during the scan means a tool may have been installed since: that answer is too old.
      if (generation !== whichGeneration) return;
      whichPending.delete(key);
      if (!whichCache.has(key)) whichCache.set(key, resolved);
    });
    whichPending.set(key, pending);
  }
  await pending;
}

/** Where a command can be, in order of preference, one group per folder. */
function whichCandidates(cmd: string, extraDirs: string[]): string[][] {
  if (path.isAbsolute(cmd)) return [[cmd]];
  const pathEnv = process.env.PATH ?? '';
  const dirs = [...extraDirs, ...pathEnv.split(path.delimiter).filter(Boolean)];
  // On Windows an extension-less file (e.g. an npm sh shim) is not executable; only try PATHEXT variants
  // unless the command already carries an extension.
  const hasExt = /\.[a-z0-9]{1,4}$/i.test(cmd);
  const exts = isWin
    ? hasExt
      ? ['']
      : (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  return dirs.map((dir) => exts.map((ext) => path.join(dir, cmd + ext)));
}

function whichScan(cmd: string, extraDirs: string[]): string | null {
  for (const candidate of whichCandidates(cmd, extraDirs).flat()) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

async function whichScanAsync(cmd: string, extraDirs: string[]): Promise<string | null> {
  for (const group of whichCandidates(cmd, extraDirs)) {
    const files = await Promise.all(group.map((candidate) => fs.stat(candidate).then((s) => s.isFile(), () => false)));
    const found = group.find((_, i) => files[i]);
    if (found) return found;
  }
  return null;
}

export const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;

/**
 * Version/login probes memoized per (binary, args) for a short window: one boot refresh probes the
 * same binary for several harness ids ('codex' and 'codex-exec' share `codex --version` + `login
 * status`), and every probe is a subprocess that costs hundreds of ms under real-time antivirus.
 */
const probeCache = new Map<string, { at: number; result: CaptureResult }>();
const probePending = new Map<string, Promise<CaptureResult>>();
const PROBE_TTL_MS = 60_000;
let probeGeneration = 0;

/** Explicit setup refreshes must see installs/sign-ins now, not a cached result from boot. */
export function clearRuntimeProbeCache(): void {
  clearWhichCache();
  probeGeneration++;
  probeCache.clear();
  probePending.clear();
}

async function probeOnce(cmd: string, args: string[], timeoutMs: number): Promise<CaptureResult> {
  const key = `${cmd}\u0000${args.join('\u0000')}`;
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.result;
  // Concurrent callers share one probe; 'codex' and 'codex-exec' refresh together at boot.
  let pending = probePending.get(key);
  if (!pending) {
    const generation = probeGeneration;
    pending = runCapture(cmd, args, { timeoutMs })
      .then((result) => {
        if (generation === probeGeneration) probeCache.set(key, { at: Date.now(), result });
        if (probePending.get(key) === pending) probePending.delete(key);
        return result;
      });
    probePending.set(key, pending);
  }
  return pending;
}

export interface CaptureResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr reached MAX_CAPTURE_BYTES. */
  truncated?: boolean;
  /** True when the child was killed by the capture timeout. */
  timedOut?: boolean;
}

/** Told about each command that ended, by whoever watches the work it is part of. */
export const commandEnded = new AsyncLocalStorage<() => void>();

/**
 * Starts a command so that it and everything it starts run at the lowest CPU priority. A process
 * takes its priority from its parent when it starts, so lowering it afterwards would miss whatever
 * was already running: on Windows cmd.exe waits for a line on stdin, and only then starts the command.
 */
function spawnLowPriority(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
  if (!isWin) return spawnTool('nice', ['-n', '19', cmd, ...args], opts);
  const command = [cmd, ...args].map(quoteWin).join(' ');
  const child = spawnTool(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"set /p VOCS_START=&${command}"`], { ...opts, windowsVerbatimArguments: true });
  if (child.pid === undefined) return child; // It did not start; its error event says why.
  try {
    setPriority(child.pid, osConstants.priority.PRIORITY_LOW);
  } catch (error) {
    void killTree(child);
    throw error;
  }
  child.stdin?.write('\r\n');
  return child;
}

export function runCapture(
  cmd: string,
  args: string[],
  /** `lowPriority` is for background work, which must give way to everything else. It takes no `input`. `signal` ends the command and waits until it is gone. */
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; lowPriority?: boolean; signal?: AbortSignal } = {}
): Promise<CaptureResult> {
  const ended = commandEnded.getStore();
  return new Promise((resolve) => {
    const stdout = { chunks: [] as Buffer[], bytes: 0, truncated: false };
    const stderr = { chunks: [] as Buffer[], bytes: 0, truncated: false };
    let settled = false;
    const append = (target: typeof stdout, data: unknown): void => {
      if (target.bytes >= MAX_CAPTURE_BYTES) {
        target.truncated = true;
        return;
      }
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      const remaining = MAX_CAPTURE_BYTES - target.bytes;
      if (chunk.byteLength > remaining) {
        target.chunks.push(chunk.subarray(0, remaining));
        target.bytes = MAX_CAPTURE_BYTES;
        target.truncated = true;
      } else {
        target.chunks.push(chunk);
        target.bytes += chunk.byteLength;
      }
    };
    const text = (target: typeof stdout): string => Buffer.concat(target.chunks, target.bytes).toString('utf8');
    const result = (code: number | null, extraStderr?: string, timedOut = false): CaptureResult => {
      if (extraStderr) append(stderr, extraStderr);
      const out: CaptureResult = { code, stdout: text(stdout), stderr: text(stderr) };
      if (stdout.truncated || stderr.truncated) out.truncated = true;
      if (timedOut) out.timedOut = true;
      return out;
    };
    let child;
    try {
      child = (opts.lowPriority ? spawnLowPriority : spawnTool)(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env });
    } catch (e) {
      resolve(result(null, String(e)));
      return;
    }
    if (!child.stdout || !child.stderr || !child.stdin) {
      resolve(result(null, 'no stdio'));
      return;
    }
    const settle = (code: number | null, extraStderr?: string, timedOut = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', stop);
      ended?.();
      resolve(result(code, extraStderr, timedOut));
    };
    const stop = (): void => {
      const gone = new Promise<void>((done) => child.once('exit', () => done()));
      void Promise.all([killTree(child), gone]).then(() => settle(null, '\nstopped'));
    };
    const timeout = setTimeout(() => {
      void killTree(child);
      // Grandchildren can inherit the pipes and keep stdio open (cmd.exe-wrapped shims on
      // Windows); settle anyway so callers never hang on a killed child.
      // Mark partial output as untrustworthy rather than a completed run.
      settle(null, `\ntimed out after ${opts.timeoutMs ?? 15_000}ms`, true);
    }, opts.timeoutMs ?? 15_000);
    opts.signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (d) => append(stdout, d));
    child.stderr.on('data', (d) => append(stderr, d));
    child.on('error', (e) => settle(null, String(e)));
    child.on('close', (code) => settle(code));
    // A dead pipe must not surface as an uncaught exception.
    child.stdin.on('error', () => undefined);
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function nodeModulesDirs(appRoot: string): string[] {
  // Development: <root>/node_modules. Packaged: appRoot is <resources>/app.asar and unpacked
  // native binaries live in <resources>/app.asar.unpacked/node_modules.
  const dirs = [path.join(appRoot, 'node_modules')];
  if (/app\.asar$/i.test(appRoot)) dirs.push(path.join(appRoot.replace(/app\.asar$/i, 'app.asar.unpacked'), 'node_modules'));
  dirs.push(path.join(path.dirname(appRoot), 'app.asar.unpacked', 'node_modules'));
  return dirs;
}

/** Bundled Claude Code runtime shipped by the Agent SDK platform package. */
export function bundledClaudePath(appRoot: string): string | null {
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const nm of nodeModulesDirs(appRoot)) {
    const p = path.join(nm, pkg, isWin ? 'claude.exe' : 'claude');
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      /* try next */
    }
  }
  try {
    const req = createRequire(path.join(appRoot, 'package.json'));
    const pkgJson = req.resolve(`${pkg}/package.json`);
    const p = path.join(path.dirname(pkgJson), isWin ? 'claude.exe' : 'claude');
    if (statSync(p).isFile()) return p;
  } catch {
    /* not installed */
  }
  return null;
}

/** Bundled Codex binary from @openai/codex-<platform>. */
export function bundledCodexPath(appRoot: string): string | null {
  const triple = codexTargetTriple();
  if (!triple) return null;
  const pkg = `@openai/codex-${process.platform}-${process.arch}`;
  for (const nm of nodeModulesDirs(appRoot)) {
    const p = path.join(nm, pkg, 'vendor', triple, 'bin', isWin ? 'codex.exe' : 'codex');
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      /* try next */
    }
  }
  // Worktrees/monorepos may share ancestor dependencies. Match the SDK resolver rather than
  // silently falling back to a PATH shim when the app's bundled dependency is available there.
  try {
    const req = createRequire(path.join(appRoot, 'package.json'));
    const pkgJson = req.resolve(`${pkg}/package.json`);
    const p = path.join(path.dirname(pkgJson), 'vendor', triple, 'bin', isWin ? 'codex.exe' : 'codex');
    if (statSync(p).isFile()) return p;
  } catch { /* not installed */ }
  return null;
}

/**
 * The native binary an npm `codex.cmd` shim launches. Unlike Claude's shim, Codex's runs
 * `node …\@openai\codex\bin\codex.js`, which spawns the platform package's binary; this resolves it
 * the way that launcher does (the platform package beside the package, then its own vendor dir).
 */
export function codexShimExecutable(shim: string): string | null {
  const triple = codexTargetTriple();
  if (!triple) return null;
  try {
    const script = /"%dp0%\\([^"%]*@openai\\codex\\bin\\codex\.js)"/i.exec(readFileSync(shim, 'utf8'))?.[1];
    if (!script) return null;
    const pkgRoot = path.dirname(path.dirname(path.join(path.dirname(shim), ...script.split('\\'))));
    const exe = isWin ? 'codex.exe' : 'codex';
    const candidates: string[] = [];
    try {
      const req = createRequire(path.join(pkgRoot, 'package.json'));
      candidates.push(path.join(path.dirname(req.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`)), 'vendor', triple, 'bin', exe));
    } catch { /* platform package not installed beside it */ }
    candidates.push(path.join(pkgRoot, 'vendor', triple, 'bin', exe));
    for (const candidate of candidates) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* try next */ }
    }
  } catch { /* unreadable shim */ }
  return null;
}

/**
 * The Codex executable a shell-less spawn can start. The exec SDK spawns `codexPathOverride`
 * directly, which fails with EINVAL for a `.cmd`/`.bat` shim on Windows, so a shim is swapped for
 * the native binary behind it, and the bundled binary stands in only when that cannot be found.
 * Codex exec must list its models from this same binary: an app-runtime install is often newer
 * than the bundled one and lists models the bundled binary does not know (the backend rejects them).
 */
export function spawnableCodex(bin: ResolvedBinary | null, appRoot: string | undefined): ResolvedBinary | null {
  if (!bin || !/[.](cmd|bat)$/i.test(bin.path)) return bin;
  const behind = codexShimExecutable(bin.path);
  if (behind) return { path: behind, source: bin.source };
  const bundled = appRoot ? bundledCodexPath(appRoot) : null;
  return bundled ? { path: bundled, source: 'bundled' } : null;
}

function codexTargetTriple(): string | null {
  const { platform, arch } = process;
  if (platform === 'linux') return arch === 'x64' ? 'x86_64-unknown-linux-musl' : arch === 'arm64' ? 'aarch64-unknown-linux-musl' : null;
  if (platform === 'darwin') return arch === 'x64' ? 'x86_64-apple-darwin' : arch === 'arm64' ? 'aarch64-apple-darwin' : null;
  if (platform === 'win32') return arch === 'x64' ? 'x86_64-pc-windows-msvc' : arch === 'arm64' ? 'aarch64-pc-windows-msvc' : null;
  return null;
}

export interface ResolvedBinary {
  path: string;
  source: HarnessBinarySource;
}

/** The npm packages the app installs and updates harness CLIs from: one table for install and check. */
export const HARNESS_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  pi: '@earendil-works/pi-coding-agent',
  dsh: '@deepseek-ai/dsh'
} as const satisfies Record<NpmHarnessId, string>;

export class RuntimeResolver {
  constructor(
    private readonly paths: RuntimePaths,
    private readonly getSettings: () => AppSettings
  ) {}

  get runtimePaths(): RuntimePaths {
    return this.paths;
  }

  private appRuntimeBin(): string[] {
    const base = this.paths.appRuntimeDir;
    return isWin ? [base] : [path.join(base, 'bin')];
  }

  /** Does the PATH scans `resolve` needs for these tools off the main thread. */
  private async warm(...tools: ToolName[]): Promise<void> {
    const s = this.getSettings();
    await Promise.all(tools
      // A pinned path or the bundled runtime is chosen without looking at PATH.
      .filter((tool) => !(s.binaries as Record<string, string | undefined>)[tool]?.trim() &&
        !((tool === 'claude' || tool === 'codex') && s[tool].runtime === 'bundled'))
      .map((tool) => warmWhich(tool, this.appRuntimeBin())));
  }

  resolve(tool: ToolName): ResolvedBinary | null {
    const s = this.getSettings();
    const explicit = (s.binaries as Record<string, string | undefined>)[tool];
    if (explicit && explicit.trim()) {
      const selected = explicit.trim();
      // The Agent SDK launches this path with spawn(), not cmd.exe. A pinned npm shim is no
      // more executable than one found on PATH; do not hand it to the SDK.
      if (tool === 'claude' && isWin && /\.(cmd|bat)$/i.test(selected)) return null;
      return { path: selected, source: 'settings' };
    }

    const preferBundled =
      (tool === 'claude' && s.claude.runtime === 'bundled') || (tool === 'codex' && s.codex.runtime === 'bundled');
    const systemOnly =
      (tool === 'claude' && s.claude.runtime === 'system') || (tool === 'codex' && s.codex.runtime === 'system');

    const bundled =
      tool === 'claude' ? bundledClaudePath(this.paths.appRoot) : tool === 'codex' ? bundledCodexPath(this.paths.appRoot) : null;
    if (preferBundled) return bundled ? { path: bundled, source: 'bundled' } : null;

    const sys = which(tool, this.appRuntimeBin()) ?? (tool === 'agy' ? which(isWin
      ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : path.join(homedir(), '.local', 'bin', 'agy'))
      // `cargo install` puts it in a folder that is often not on a desktop app's PATH.
      : tool === 'vh' ? ['.cargo', '.local'].map((dir) => which(path.join(homedir(), dir, 'bin', isWin ? 'vh.exe' : 'vh'))).find(Boolean) ?? null : null);
    // The Claude Agent SDK spawns the executable directly; an npm .cmd/.bat shim cannot be
    // spawned without a shell on Windows. Never report it as available, even if the bundled
    // binary has gone missing or the user requested system-only mode.
    if (tool === 'claude' && isWin && sys && /\.(cmd|bat)$/i.test(sys)) {
      // An npm install of Claude Code (global, or in the app runtime dir) puts its native binary
      // behind the shim. That is the install the user updates, so it wins over the bundled one.
      const behind = cmdShimExecutable(sys);
      if (behind) return { path: behind, source: sys.startsWith(this.paths.appRuntimeDir) ? 'app-runtime' : 'system' };
      if (!systemOnly && bundled) return { path: bundled, source: 'bundled' };
      // A shim earlier on PATH need not hide a real executable later on PATH.
      const native = which('claude.exe', this.appRuntimeBin());
      if (native) return { path: native, source: native.startsWith(this.paths.appRuntimeDir) ? 'app-runtime' : 'system' };
      return null;
    }
    if (sys) return { path: sys, source: sys.startsWith(this.paths.appRuntimeDir) ? 'app-runtime' : 'system' };
    if (!systemOnly && bundled) return { path: bundled, source: 'bundled' };
    return null;
  }

  /** Path to a bundled resource (e.g. the pi approvals extension). */
  resource(...segments: string[]): string {
    const primary = path.join(this.paths.resourcesDir, ...segments);
    if (segments[0] === 'skills' && segments[1]?.startsWith('v') && !statSync(primary, { throwIfNoEntry: false })) {
      return path.join(this.paths.appRoot, 'node_modules', 'vstack', 'skills', ...segments.slice(1));
    }
    return primary;
  }

  async availability(id: HarnessId): Promise<HarnessAvailability> {
    switch (id) {
      case 'claude': {
        await this.warm('claude');
        const bin = this.resolve('claude');
        if (!bin) return isWin
          ? { available: false, detail: 'No launchable Claude Code runtime found (Windows .cmd/.bat shims cannot be started by the Agent SDK).', installHint: 'Reinstall Vocs Code (or run npm install --include=dev in a dev checkout), or select a native Claude executable.' }
          : { available: false, detail: 'No Claude Code runtime found.', installHint: 'npm install -g @anthropic-ai/claude-code' };
        const v = await probeOnce(bin.path, ['--version'], 20_000);
        const login = v.code === 0 ? await probeOnce(bin.path, ['auth', 'status', '--json'], 20_000) : undefined;
        const { authenticated, authMethod } = readClaudeAuthStatus(login);
        return {
          available: v.code === 0,
          version: v.stdout.trim() || undefined,
          binaryPath: bin.path,
          source: bin.source,
          detail: v.code !== 0 ? 'Claude runtime could not start. Check its installation.' : authenticated === 'unknown' ? 'Runtime installed; sign-in could not be verified. Sign in or update the runtime, then check again.' : `${bin.source} runtime`,
          authenticated,
          authMethod
        };
      }
      case 'codex':
      case 'codex-exec': {
        await this.warm('codex');
        const bin = this.resolve('codex');
        if (!bin) return { available: false, detail: 'Codex CLI not found.', installHint: 'npm install -g @openai/codex' };
        const v = await probeOnce(bin.path, ['--version'], 20_000);
        const login = v.code === 0 ? await probeOnce(bin.path, ['login', 'status'], 20_000) : undefined;
        const text = login ? login.stdout + login.stderr : '';
        const complete = login && !login.timedOut && !login.truncated;
        const signedOut = complete && /not logged in/i.test(text);
        const signedIn = complete && login.code === 0 && /logged in/i.test(text) && !signedOut;
        const authenticated = signedIn ? true : signedOut ? false : 'unknown';
        return {
          available: v.code === 0,
          version: v.stdout.trim() || undefined,
          binaryPath: bin.path,
          source: bin.source,
          // `login status` can include a preview of an API key: don't copy its text into the UI/log.
          detail: v.code !== 0 ? 'Codex runtime could not start. Check its installation.' : signedIn ? 'Codex sign-in detected.' : signedOut ? 'Sign in to Codex with ChatGPT or an API key.' : 'Runtime installed; sign-in could not be checked. Try again.',
          authenticated,
          authMethod: signedIn ? /api key/i.test(text) ? 'api-key' : /chatgpt/i.test(text) ? 'subscription' : 'other' : undefined
        };
      }
      case 'pi': {
        await this.warm('pi');
        const bin = this.resolve('pi');
        const piSdk = piSdkStatus(this, this.getSettings().pi?.sdkPath);
        // Pi SDK sessions share the profile's sign-in, so it is checked even without a Pi CLI.
        if (!bin) return { available: false, detail: 'pi not found on PATH.', installHint: 'npm install -g @earendil-works/pi-coding-agent', piSdk, authenticated: await piHasCredentials() };
        const v = await probeOnce(bin.path, ['--version'], 20_000);
        const authenticated = await piHasCredentials();
        return { available: v.code === 0, version: v.stdout.trim() || undefined, binaryPath: bin.path, source: bin.source, authenticated, piSdk };
      }
      case 'acp': {
        await this.warm('dsh', 'npx');
        const dsh = this.resolve('dsh');
        const npx = this.resolve('npx');
        if (dsh) {
          const v = await probeOnce(dsh.path, ['--version'], 30_000);
          return {
            available: v.code === 0,
            version: v.stdout.trim() || undefined,
            binaryPath: dsh.path,
            source: dsh.source,
            detail: v.code === 0 ? 'DeepSeek Harness found' : 'DeepSeek Harness could not start. Check Node.js and its installation.',
            authenticated: 'unknown'
          };
        }
        if (npx)
          return {
            available: true,
            binaryPath: npx.path,
            source: npx.source,
            detail: 'ACP agents can be launched through npx (dsh is not installed globally).',
            authenticated: 'unknown',
            installHint: 'npm install -g @deepseek-ai/dsh'
          };
        return { available: false, detail: 'Neither dsh nor npx found.', installHint: 'npm install -g @deepseek-ai/dsh' };
      }
      case 'freehand':
        return probeFreehand(this);
      case 'vocs-harness': {
        await this.warm('vh');
        const bin = this.resolve('vh');
        const installHint = 'Install Vocs Harness, then recheck setup.';
        if (!bin) return { available: false, detail: 'Vocs Harness (vh) was not found.', installHint };
        const probe = await probeOnce(bin.path, ['--version'], 8_000);
        const version = probe.code === 0 && /^vh\s/.test(probe.stdout.trim()) ? parseVersion(probe.stdout) : null;
        const binary = { binaryPath: bin.path, source: bin.source, version: version ?? undefined };
        if (!version) return { ...binary, available: false, detail: 'Vocs Harness could not start. Check the vh path.', installHint };
        // Reports which providers have credentials; it asks no model anything.
        const listed = await probeOnce(bin.path, ['models', '--json'], 20_000);
        let authenticated: HarnessAvailability['authenticated'] = 'unknown';
        try {
          if (listed.code === 0) authenticated = parseVocsHarnessModels(listed.stdout).length > 0;
        } catch { /* An unreadable list does not make vh missing. */ }
        return {
          ...binary, available: true, authenticated,
          detail: authenticated === true ? 'Vocs Harness has models ready to use.' : authenticated === false ? 'Vocs Harness is installed but has no provider credentials.' : 'Vocs Harness is installed. Its providers could not be checked.'
        };
      }
      case 'antigravity': {
        await this.warm('agy');
        const bin = this.resolve('agy');
        const installHint = `Install Google Antigravity CLI ${ANTIGRAVITY_MIN_VERSION} or newer.`;
        if (!bin) return { available: false, detail: 'Antigravity CLI (agy) was not found.', installHint };
        const probe = await probeOnce(bin.path, ['--version'], 8_000);
        const version = probe.code === 0 ? parseVersion(probe.stdout) : null;
        const binary = { binaryPath: bin.path, source: bin.source, version: version ?? undefined };
        if (!version || compareVersions(version, ANTIGRAVITY_MIN_VERSION) < 0) {
          return { ...binary, available: false, detail: version ? installHint : 'Antigravity CLI could not start. Check the agy executable path.', installHint };
        }
        let authenticated: HarnessAvailability['authenticated'] = 'unknown';
        try {
          await fs.mkdir(this.paths.appRuntimeDir, { recursive: true });
          authenticated = await checkAntigravityAccount(bin.path, this.paths.appRuntimeDir);
        } catch { /* A failed account probe does not make the CLI missing. */ }
        return {
          ...binary, available: true, authenticated,
          detail: authenticated === true ? 'Google sign-in detected.' : authenticated === false ? ANTIGRAVITY_SIGN_IN_MESSAGE : 'Antigravity CLI is installed. Sign-in could not be verified.'
        };
      }
      case 'cursor': {
        const sdk = await loadCursorAuth();
        if (!sdk) return { available: false, detail: CURSOR_SDK_REPAIR };
        const key = !!process.env.CURSOR_API_KEY?.trim();
        // The SDK falls back to stored login only when the environment key is absent.
        const authenticated = key || (process.env.CURSOR_API_KEY === undefined && await cursorAccountDetected(sdk.auth));
        return {
          available: true, source: 'bundled',
          detail: 'Bundled Cursor SDK (local runtime). Cursor CLI is not required.',
          authenticated,
          authMethod: key ? 'api-key' : authenticated === true ? 'sdk-account' : undefined
        };
      }
      case 'native':
        return { available: false, detail: 'Native loop is retired. Choose another harness.' };
    }
  }

  /**
   * Installs a harness CLI into the app runtime dir with npm. `pi-sdk` installs the Pi version this
   * build pins under a prefix of its own, so a Pi CLI the user runs keeps its version.
   */
  async install(id: NpmHarnessId | 'pi-sdk'): Promise<{ ok: boolean; log: string }> {
    const sdk = id === 'pi-sdk';
    if (typeof id !== 'string' || (!sdk && !Object.prototype.hasOwnProperty.call(HARNESS_PACKAGES, id))) throw new Error('Unsupported harness installer');
    const pkg = sdk ? `${HARNESS_PACKAGES.pi}@${PI_SDK_COMPATIBLE_VERSION}` : `${HARNESS_PACKAGES[id as NpmHarnessId]}@latest`;
    const prefix = sdk ? managedPiSdkPrefix(this.paths.appRuntimeDir) : this.paths.appRuntimeDir;
    await warmWhich('npm');
    const npm = which('npm');
    if (!npm) return { ok: false, log: 'Node.js/npm is not available. Install Node.js from https://nodejs.org, restart Vocs Code, then retry. Bundled Claude/Codex runtimes do not require this installer.' };
    await fs.mkdir(prefix, { recursive: true });
    const r = await runCapture(npm, ['install', '-g', '--prefix', prefix, pkg], {
      timeoutMs: 600_000
    });
    // The install put a new binary in the runtime dir; drop the memoized misses so it is found,
    // and the version probes so the next read reports what was just installed rather than the TTL.
    if (r.code === 0) clearRuntimeProbeCache();
    return { ok: r.code === 0, log: r.stdout + r.stderr };
  }

  /**
   * Installed-vs-published versions for the harness CLIs the app installs from npm. Probes
   * availability the way the Settings card does, then makes one registry lookup per package.
   */
  async checkUpdates(ids: HarnessId[], deps: { fetchImpl?: FetchLike } = {}): Promise<Partial<Record<HarnessId, HarnessUpdate>>> {
    const installed: Partial<Record<HarnessId, HarnessAvailability>> = {};
    // Only ids with a package behind them are probed: anything else has nothing to compare against.
    const wanted = ids.filter((id) => npmInstallId(id) !== undefined);
    await Promise.all(wanted.map(async (id) => (installed[id] = await this.availability(id))));
    return checkHarnessUpdates(installed, deps);
  }
}

/** npm registry lookups are small but can hang; this caps the wait when the network is slow. */
const REGISTRY_TIMEOUT_MS = 8_000;
/**
 * How long a published version stays fresh. A check can be run as often as the user clicks, and the
 * registry asks not to be polled: one lookup per package per window.
 */
const LATEST_TTL_MS = 10 * 60_000;

type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const latestVersionCache = new Map<string, { at: number; result: { version?: string; error?: string } }>();
/** In-flight lookups, so harness ids that share a package cost one request rather than two. */
const latestVersionPending = new Map<string, Promise<{ version?: string; error?: string }>>();

/** Test seam: the registry cache lives as long as the module, so stubbed cases need a clean slate. */
export function clearLatestVersionCache(): void {
  latestVersionCache.clear();
  latestVersionPending.clear();
}

/**
 * The first semver-looking token of a CLI's version line: '2.1.280 (Claude Code)' and
 * 'codex-cli 0.154.0' both name a version, and the rest of the line is not ours to interpret.
 */
export function parseVersion(text: string): string | null {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(text)?.[1] ?? null;
}

function splitVersion(version: string): { segments: number[]; prerelease: string } {
  const withoutBuild = version.trim().replace(/^[v=\s]+/, '').split('+')[0];
  const dash = withoutBuild.indexOf('-');
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return { segments: core.split('.').map((s) => Number.parseInt(s, 10) || 0), prerelease: dash === -1 ? '' : withoutBuild.slice(dash + 1) };
}

/** Numeric-segment compare; a prerelease sorts below the release it precedes. Negative means a < b. */
export function compareVersions(a: string, b: string): number {
  const left = splitVersion(a);
  const right = splitVersion(b);
  for (let i = 0; i < Math.max(left.segments.length, right.segments.length); i++) {
    const delta = (left.segments[i] ?? 0) - (right.segments[i] ?? 0);
    if (delta) return delta < 0 ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

/**
 * Newest version an npm package publishes, from the registry's `/latest` manifest. Cached for
 * LATEST_TTL_MS including failures, so a second click after an offline check does not go out again.
 */
export async function fetchLatestVersion(
  pkg: string,
  deps: { fetchImpl?: FetchLike } = {}
): Promise<{ version?: string; error?: string }> {
  const cached = latestVersionCache.get(pkg);
  if (cached && Date.now() - cached.at < LATEST_TTL_MS) return cached.result;
  // Codex and codex-exec are two ids over one CLI: whoever asks first makes the request.
  let pending = latestVersionPending.get(pkg);
  if (!pending) {
    pending = lookupLatestVersion(pkg, deps).then((result) => {
      latestVersionCache.set(pkg, { at: Date.now(), result });
      latestVersionPending.delete(pkg);
      return result;
    });
    latestVersionPending.set(pkg, pending);
  }
  return pending;
}

async function lookupLatestVersion(pkg: string, deps: { fetchImpl?: FetchLike }): Promise<{ version?: string; error?: string }> {
  // The scoped name's slash must be escaped; the registry route is otherwise a plain path.
  const url = `https://registry.npmjs.org/${pkg.replace('/', '%2F')}/latest`;
  const doFetch = deps.fetchImpl ?? (fetch as unknown as FetchLike);
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) return { error: `the npm registry answered ${res.status}` };
    const body = (await res.json()) as { version?: unknown };
    return typeof body?.version === 'string' && body.version.trim() ? { version: body.version.trim() } : { error: `${pkg} publishes no version` };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Whether a binary in the app runtime dir is what this harness runs. An explicit `binaries.<tool>`
 * path and a runtime the app bundles both take precedence over that dir, so an install there would
 * be shadowed: the card explains why instead of offering a button that could not change anything.
 */
function appRuntimeWins(av: HarnessAvailability): boolean {
  return av.source === 'system' || av.source === 'app-runtime';
}

/**
 * Compares each installed harness CLI against the newest version its npm package publishes. Ids the
 * app has no package for (native, cursor) and harnesses that reported no version are skipped.
 */
export async function checkHarnessUpdates(
  installed: Partial<Record<HarnessId, HarnessAvailability>>,
  deps: { fetchImpl?: FetchLike } = {}
): Promise<Partial<Record<HarnessId, HarnessUpdate>>> {
  const out: Partial<Record<HarnessId, HarnessUpdate>> = {};
  await Promise.all(
    (Object.entries(installed) as [HarnessId, HarnessAvailability][]).map(async ([id, av]) => {
      const pkgKey = npmInstallId(id);
      const current = av?.version ? parseVersion(av.version) : null;
      if (!pkgKey || !av || !av.available || !current) return;
      const pkg = HARNESS_PACKAGES[pkgKey];
      const updatable = appRuntimeWins(av);
      const { version: latest, error } = await fetchLatestVersion(pkg, deps);
      if (!latest) {
        out[id] = { package: pkg, current, newer: false, updatable, error };
        return;
      }
      const newer = compareVersions(latest, current) > 0;
      out[id] = {
        package: pkg,
        current,
        latest,
        newer,
        updatable,
        reason: newer && !updatable ? (av.source === 'settings' ? 'its binary path is pinned under Settings → Harnesses' : 'it runs the runtime Vocs Code bundles, which moves with an app update') : undefined
      };
    })
  );
  return out;
}

export async function claudeHasCredentials(): Promise<boolean> {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true;
  return exists(path.join(claudeConfigDir(), '.credentials.json'));
}

/** pi keeps provider logins in <agent dir>/auth.json; PI_CODING_AGENT_DIR overrides ~/.pi/agent. */
export async function piHasCredentials(): Promise<boolean> {
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY) return true;
  try {
    const file = path.join(piAgentDir(), 'auth.json');
    // A FIFO or device here would block the read, and with it every harness's availability check.
    if (!(await fs.stat(file)).isFile()) return false;
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.values(parsed).some((v) => v !== null && v !== undefined && (typeof v !== 'object' || Object.keys(v as object).length > 0));
  } catch {
    return false;
  }
}
