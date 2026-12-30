/**
 * Transport-agnostic handler registry: every invoke channel, bound once, Electron-free.
 *
 * `ipc.ts` binds it to Electron's `ipcMain`; agent tools invoke it with the `agent` actor. Electron
 * affordances arrive via `DesktopBridge`, push delivery via `deps.push`, and domain channels live
 * under `src/main/handlers/`.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isPrMergeChannel, type IpcChannel, type IpcRequest, type IpcResponse } from '../shared/ipc';
import { incidents } from './incidents';
import { SharedSkillsStore } from './shared-skills';
import { isIntelligenceOwnerRequest } from '../shared/intelligence';
import type { HarnessAvailability, HarnessId, SessionMeta } from '../shared/types';
import { spawnTool } from './harness/spawn';
import type { GitnexusIndexReason } from './mcp';
import { ModelCatalogCache } from './model-catalog-cache';
import { clearRuntimeProbeCache, which } from './runtime';
import { errorMessage } from './util/async';
import { registerAccountRemoteHandlers } from './handlers/account-remote';
import { registerAppHandlers } from './handlers/app';
import {
  sessionIdSchema,
  SLOW_DIAGNOSTIC_IPC_MS,
  SLOW_HANDLER_MS,
  type DesktopBridge,
  type HandlerContext,
  type HandlerDeps,
  type HandlerRegistry,
  type OpenDialogOptions,
  type SaveDialogOptions
} from './handlers/context';
import { registerGitFsHandlers } from './handlers/git-fs';
import { isBotsChannel } from '../shared/bots';
import { registerBotHandlers } from './handlers/bots';
import { registerHarnessHandlers } from './handlers/harnesses';
import { registerKnowledgeTerminalHandlers } from './handlers/knowledge-terminal';
import { registerMcpCuaHandlers } from './handlers/mcp-cua';
import { registerSessionHandlers } from './handlers/sessions';
import { registerSharedSkillHandlers } from './handlers/shared-skills';
import { registerSettingsProviderHandlers } from './handlers/settings-providers';

export type { DesktopBridge, HandlerDeps, HandlerRegistry, OpenDialogOptions, SaveDialogOptions };

/**
 * The actor half of desktop ownership: operations only the `desktop` actor may run, never an agent
 * tool, a paired browser or another default caller. Returns the refusal message, or undefined.
 * The frame half is `frameOwnerRefusal` in ipc.ts; tests/owner-gating-lockstep.test.ts keeps the
 * two classifications in step.
 */
export function desktopOwnerRefusal(channel: string, req: unknown): string | undefined {
  if (isPrMergeChannel(channel)) return 'PR merges require the local desktop owner.';
  if (channel.startsWith('connectors:')) return 'Connector setup requires the local desktop owner.';
  if (channel.startsWith('vocsAccount:')) return 'Vocs account sign-in requires the local desktop owner.';
  if (channel.startsWith('control:')) return 'External control grants require the local desktop owner.';
  if (channel.startsWith('housekeep:')) return 'Housekeep requires the local desktop owner.';
  if (isBotsChannel(channel)) return 'Vocs Bots requires the local desktop owner.';
  if (channel.startsWith('sharedSkills:')) return 'Shared skills require the local desktop owner.';
  // The playbook pack writes into the user's harness homes: the desktop owner only.
  if (channel.startsWith('skillPack:')) return 'Playbook skill sync requires the local desktop owner.';
  if (isIntelligenceOwnerRequest(channel, req)) return 'Intelligence settings and memory management require the local desktop owner.';
  if (channel === 'analytics:refreshPullRequests') return 'PR analytics refresh requires the local desktop owner.';
  if (channel === 'pi:firstPromptCommands') return 'Local Pi command discovery requires the local desktop owner.';
  if (channel === 'harness:login') return 'Harness sign-in requires the local desktop owner.';
  if (channel.startsWith('subscriptions:')) return 'Subscription usage requires the local desktop owner.';
  if (channel === 'fs:writeText') return 'Saving workspace text requires the local desktop owner.';
  if (channel === 'app:exportDiagnostics') return 'Exporting diagnostics requires the local desktop owner.';
  if (channel === 'desktop:setFocus' || channel === 'desktop:setVisible') return 'Updating desktop focus requires the local desktop owner.';
  if (channel.startsWith('closing:')) return 'Closing Vocs Code requires the local desktop owner.';
  return undefined;
}

export function createHandlerRegistry(deps: HandlerDeps): HandlerRegistry {
  const { settings, sessions } = deps;
  const handlers = new Map<IpcChannel, (req: never, actor?: 'user' | 'agent' | 'desktop') => unknown>();
  const shutdownHooks: Array<() => Promise<void> | void> = [];

  const availabilityCache = new Map<HarnessId, { at: number; value: HarnessAvailability }>();
  let availabilityGen = 0;
  const invalidateAvailability = () => {
    availabilityGen++;
    availabilityCache.clear();
    clearRuntimeProbeCache();
  };

  // Built on first use: a registry that never lists models must not need a userData path.
  let modelCatalogCache: ModelCatalogCache | undefined = deps.modelCatalog;
  const modelCatalog = (): ModelCatalogCache => {
    if (modelCatalogCache) return modelCatalogCache;
    let dir: string | undefined;
    try {
      dir = deps.desktop.userDataPath();
    } catch {
      dir = undefined;
    }
    return (modelCatalogCache = new ModelCatalogCache(dir, { log: deps.log }));
  };

  // Folders the local user picked in this run. A freshly picked folder is in neither settings.folders
  // nor any session yet, so the per-folder git probes would refuse it; the native dialog is proof
  // enough that the user chose the path, and no remote client can reach app:pickFolder.
  const pickedFolders = new Set<string>();

  let housekeepSettingsWrites = 0;

  function handle<K extends IpcChannel>(channel: K, fn: (req: IpcRequest<K>, actor?: 'user' | 'agent' | 'desktop') => Promise<IpcResponse<K>> | IpcResponse<K>): void {
    handlers.set(channel, fn as (req: never, actor?: 'user' | 'agent' | 'desktop') => unknown);
  }

  /** Every handler module resolves a session through here (tests/workspace-gate.test.ts). */
  const sessionMeta = (id: string) => sessions.get(id);

  const workspaceMeta = (id: string) => {
    const session = sessionMeta(id);
    if (session && !session.cwd?.trim()) throw new Error('Session has no workspace');
    return session;
  };

  const sessionFor = (id: unknown): SessionMeta => {
    const session = sessionMeta(sessionIdSchema.parse(id));
    if (!session) throw new Error('Session not found');
    return session;
  };

  const workspaceFor = (id: string): SessionMeta => {
    const session = workspaceMeta(id);
    if (!session) throw new Error('Session not found');
    return session;
  };

  const cwdOf = (sessionId: string): string => workspaceFor(sessionId).cwd;

  const knowledgeScopeOf = (sessionId: string) => {
    const m = workspaceFor(sessionId);
    if (!m.config.projectRoot?.trim()) throw new Error('Session has no project workspace');
    return { projectRoot: m.config.projectRoot, cwd: m.cwd, ...(m.worktreeBranch ? { branch: m.worktreeBranch } : {}) };
  };

  const launchEditor = async (p: string, line?: number): Promise<{ ok: boolean; error?: string }> => {
    const s = settings.get();
    const editor = s.binaries.editor?.trim() || 'code';
    const bin = which(editor);
    if (!bin) return { ok: false, error: `Editor "${editor}" not found on PATH. Set it under Settings → Binaries.` };
    try {
      const args = /code/i.test(editor) ? ['--goto', line ? `${p}:${line}` : p] : [p];
      const child = spawnTool(bin, args, { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  };

  const scheduleGitnexus = (session: SessionMeta, reason: GitnexusIndexReason): void => {
    deps.gitnexusIndexer?.schedule({ cwd: session.cwd, projectRoot: session.config.projectRoot, reason });
  };

  /** Agent tools cannot export through the desktop chooser, and Antigravity takes direct user prompts only. */
  function guardAgentBoundary(channel: string, input: unknown): void {
    if (channel === 'app:fileSaveAs') throw new Error('User export cannot originate from an agent tool.');
    const req = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    if (channel === 'sessions:send' && typeof req.id === 'string' && sessionMeta(req.id)?.config.harness === 'antigravity') {
      throw new Error('Antigravity sessions are driven by direct user prompts.');
    }
    if (channel === 'sessions:send' && req.input && typeof req.input === 'object' && (req.input as Record<string, unknown>).overrideWriterLease === true) {
      throw new Error('Overriding an active workspace writer lease requires explicit user confirmation.');
    }
    if (channel === 'sessions:switchHarness' && req.harness === 'antigravity') {
      throw new Error('Antigravity sessions are driven by direct user prompts.');
    }
    if (channel === 'sessions:create') {
      if (req.overrideWriterLease === true) {
        throw new Error('Overriding an active workspace writer lease requires explicit user confirmation.');
      }
      const config = req.config && typeof req.config === 'object' ? (req.config as Record<string, unknown>) : {};
      if (config.harness === 'antigravity') throw new Error('Antigravity sessions are driven by direct user prompts.');
    }
  }

  async function invokeChannel(channel: string, req: unknown, actor: 'user' | 'agent' | 'desktop' = 'user'): Promise<unknown> {
    const ownerRefusal = actor === 'desktop' ? undefined : desktopOwnerRefusal(channel, req);
    if (ownerRefusal) throw new Error(ownerRefusal);
    const fn = handlers.get(channel as IpcChannel);
    if (!fn) {
      deps.log('warn', `ipc: unknown channel ${channel}`);
      throw new Error(`Unknown channel: ${channel}`);
    }
    const t0 = Date.now();
    let failed = false;
    try {
      if (actor === 'agent') guardAgentBoundary(channel, req);
      let result: unknown;
      try {
        result = fn(req as never, actor);
      } finally {
        incidents.handler(channel as IpcChannel, t0, true);
      }
      return await result;
    } catch (e) {
      failed = true;
      // The renderer shows the message as a toast, but a toast is gone in seconds; the log line
      // is what a bug report has. Only the channel and the error — never the request, which for
      // secrets:set is the key itself.
      if (channel === 'fs:readImageExternal' && (e as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        incidents.hit('imageMissing', Date.now() - t0);
      } else {
        const message = errorMessage(e);
        deps.log('warn', `ipc ${channel} failed: ${message}`);
        deps.diagnostics?.emit({
          level: 'warn',
          subsystem: 'ipc',
          event: 'ipc.error',
          durationMs: Date.now() - t0,
          ok: false,
          meta: { channel, actor, error: message }
        });
      }
      throw e;
    } finally {
      incidents.handler(channel as IpcChannel, t0, false);
      const ms = Date.now() - t0;
      if (ms >= SLOW_HANDLER_MS) deps.log('warn', `slow ipc ${channel}: ${ms}ms`);
      if (ms >= SLOW_DIAGNOSTIC_IPC_MS) {
        deps.diagnostics?.emit({
          level: ms >= SLOW_HANDLER_MS ? 'warn' : 'info',
          subsystem: 'ipc',
          event: 'ipc.slow',
          durationMs: ms,
          ok: !failed,
          meta: { channel, actor }
        });
      }
    }
  }

  const ctx: HandlerContext = {
    deps,
    handle,
    invokeChannel,
    sessionMeta,
    workspaceMeta,
    workspaceFor,
    sessionFor,
    cwdOf,
    knowledgeScopeOf,
    pickedFolders,
    launchEditor,
    scheduleGitnexus,
    availabilityCache,
    availabilityGeneration: () => availabilityGen,
    invalidateAvailability,
    modelCatalog,
    trackHousekeepWrite: async (work) => {
      housekeepSettingsWrites++;
      try {
        return await work();
      } finally {
        housekeepSettingsWrites--;
      }
    },
    isHousekeepWriting: () => housekeepSettingsWrites > 0,
    onShutdown: (fn) => {
      shutdownHooks.push(fn);
    }
  };

  registerAccountRemoteHandlers(ctx);
  registerAppHandlers(ctx);
  registerSettingsProviderHandlers(ctx);
  registerHarnessHandlers(ctx);
  let sharedSkills = deps.sharedSkills;
  const skills = () => sharedSkills ??= new SharedSkillsStore(path.join(deps.desktop.userDataPath(), 'shared-skills.json'));
  registerSharedSkillHandlers(ctx, skills);
  registerMcpCuaHandlers(ctx);
  registerSessionHandlers(ctx);
  registerBotHandlers(ctx);
  registerGitFsHandlers(ctx);
  registerKnowledgeTerminalHandlers(ctx);

  return {
    channels: () => Array.from(handlers.keys()),
    invoke: invokeChannel,
    assertControlResource: async ({ sessionId, projectRoot }) => {
      const target = sessionId ? sessionFor(sessionId).cwd : projectRoot;
      if (!target || !path.isAbsolute(target)) throw new Error('Invalid control resource.');
      await fs.realpath(target); // Unlike legacy desktop probes, automation never falls back on a failed canonical read.
    },
    shutdown: async () => {
      await Promise.all(shutdownHooks.map((fn) => Promise.resolve(fn())));
    }
  };
}
