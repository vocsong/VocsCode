/** Startup phase 2: GitNexus, the project wiki, memory, the Graphify graph and the gateway sessions reach them through. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PUSH_CHANNELS } from '../../shared/ipc';
import { gitIdentityFacts, gitResolveCommit } from '../git';
import { git } from '../git/exec';
import { pushToRenderer } from '../ipc';
import { KnowledgeService } from '../knowledge/service';
import { createKnowledgeCompleter } from '../knowledge/llm';
import { createGitnexusAnchorResolver } from '../knowledge/anchors';
import { IntelligenceGateway, callIntelligenceTool } from '../intelligence/gateway';
import { GraphifyProvider, TESTED_GRAPHIFY_VERSION } from '../intelligence/graphify';
import { GraphScheduler } from '../intelligence/graph-scheduler';
import { graphHead, graphHeadStamp, snapshotCommittedCode } from '../intelligence/graph-snapshot';
import { MemoryStore } from '../intelligence/memory-store';
import { PassiveLearning } from '../intelligence/passive-learning';
import { normalizeRoot, ProjectRegistry } from '../intelligence/registry';
import { IntelligenceService } from '../intelligence/service';
import { KnowledgeUsage } from '../intelligence/usage';
import { resolveIntelligenceSettings } from '../../shared/intelligence';
import { GITNEXUS_SERVER_ID, gitnexusSharedRoots, readGitnexusRegistry, realGitnexusHome, visibleGitnexusEntries } from '../mcp/gitnexus';
import { GitnexusIndexer } from '../mcp/indexer';
import { describeError } from '../log';
import { SharedGitnexusServer } from '../mcp/shared-server';
import { which, type RuntimeResolver } from '../runtime';
import { providerSecrets } from '../secret-ids';
import type { BootContext } from './context';
import type { DerivedStores, Stores } from './storage';

type IntelligenceDeps = BootContext & Stores & Pick<DerivedStores, 'projects' | 'search' | 'sqliteWorker'> & {
  readonly runtime: RuntimeResolver;
  readonly isPackaged: boolean;
};
export type IntelligenceServices = Readonly<ReturnType<typeof startIntelligence>>;

export function startIntelligence({ userData, log, diagnostics, currentWindow, settings, secrets, store, projects, search, sqliteWorker, runtime, isPackaged }: IntelligenceDeps) {
  // Assigned further down; a deleted session takes its capability and its unverified memory with it.
  let intelligence: IntelligenceService | null = null;
  let intelligenceGateway: IntelligenceGateway | null = null;
  let passiveLearning: PassiveLearning | null = null;
  store.hooks = {
    prepareAppend: (id, item) => passiveLearning?.prepare(id, item),
    onAppend: (id, item) => search.indexItem(id, item),
    onRewrite: (id, replacement) => {
      passiveLearning?.discard(id);
      search.resyncSession(id);
      if (replacement && intelligence) {
        void intelligence
          .onTranscriptRewritten(id, replacement)
          .then((removed) => {
            if (removed > 0) pushToRenderer(currentWindow(), PUSH_CHANNELS.projectMemoryChanged, { sessionId: id });
          })
          .catch((error) => log('warn', `intelligence: transcript rewrite cleanup failed: ${describeError(error)}`));
      }
    },
    onRemove: (id) => {
      passiveLearning?.discard(id);
      void search.dropSession(id);
      intelligenceGateway?.revoke(id);
      if (intelligence) {
        void intelligence
          .onSessionRemoved(id)
          .catch((error) => log('warn', `intelligence: session removal cleanup failed: ${describeError(error)}`));
      }
    }
  };

  // Prefer an installed `gitnexus`; otherwise run it through npx. Resolved lazily on first use so
  // cold startup does not scan PATH synchronously.
  const resolveGitnexusTool = () => {
    const gitnexusBinary = which('gitnexus');
    const npxBinary = gitnexusBinary ? null : which('npx');
    return { gitnexusBinary, npxBinary };
  };
  const sharedGitnexus = new SharedGitnexusServer({
    resolve: () => {
      const { gitnexusBinary, npxBinary } = resolveGitnexusTool();
      return {
        command: gitnexusBinary ?? npxBinary ?? 'npx',
        baseArgs: gitnexusBinary ? ['serve'] : ['-y', 'gitnexus@latest', 'serve']
      };
    },
    log
  });
  const gitnexusIndexer = new GitnexusIndexer({
    resolve: () => {
      const { gitnexusBinary, npxBinary } = resolveGitnexusTool();
      return {
        command: gitnexusBinary ?? npxBinary,
        baseArgs: gitnexusBinary ? [] : ['-y', 'gitnexus@latest']
      };
    },
    enabled: (projectRoot) => {
      const current = settings.get();
      if ((current.mcpDisabledBuiltins ?? []).includes(GITNEXUS_SERVER_ID)) return false;
      return !(current.mcpProjectState?.[projectRoot]?.disabledBuiltin ?? []).includes(GITNEXUS_SERVER_ID);
    },
    indexed: async (checkout) => {
      const [entry] = visibleGitnexusEntries(await readGitnexusRegistry(realGitnexusHome()), { projectRoot: checkout, cwd: checkout, sharedRoots: [] });
      return entry ? { ...(typeof entry.lastCommit === 'string' ? { commit: entry.lastCommit } : {}) } : null;
    },
    head: async (checkout) => {
      const { code, stdout } = await git(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      return code === 0 ? stdout.trim() || null : null;
    },
    log
  });

  // Layer 2 project knowledge: the wiki store, its background jobs, and the digest every new
  // session may be primed with. The MCP server it feeds is a built-in, materialized per session.
  const transcriptLines = async (sessionId: string): Promise<string[]> => {
    const items = await store.readTranscript(sessionId);
    const lines: string[] = [];
    for (const item of items.slice(-60)) {
      if (item.kind === 'user') lines.push(`user: ${item.text.slice(0, 500)}`);
      else if (item.kind === 'assistant' && item.text.trim()) lines.push(`assistant: ${item.text.slice(0, 500)}`);
      else if (item.kind === 'tool') lines.push(`tool ${item.name} [${item.status}] ${(item.summary ?? item.title ?? '').slice(0, 200)}`);
      else if (item.kind === 'turn' && item.error) lines.push(`turn ${item.status}: ${item.error.slice(0, 200)}`);
    }
    return lines;
  };
  const knowledgeCompleter = createKnowledgeCompleter({ settings: () => settings.get(), getSecret: providerSecrets((id) => secrets.get(id)), log });
  const knowledge = new KnowledgeService({
    log,
    settings: () => settings.get(),
    transcript: transcriptLines,
    synth: {
      completer: knowledgeCompleter
    },
    anchors: createGitnexusAnchorResolver({
      // A cold shared server is started lazily; the panel must not wait on it forever.
      url: () => Promise.race([sharedGitnexus.ensure(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000))]),
      repoName: async (scope) => {
        const registry = await readGitnexusRegistry(realGitnexusHome());
        const entry = visibleGitnexusEntries(registry, { projectRoot: scope.projectRoot, cwd: scope.cwd, sharedRoots: gitnexusSharedRoots(settings.get()) })[0];
        return entry?.name ?? null;
      },
      log
    })
  });

  // The intelligence core: stable project identity and collections, the memory ledger, the local
  // Graphify cache, and the gateway. Passive turn capture stays on-device; model-assisted
  // wiki jobs and session reflection are separate paths.
  const intelligenceDir = path.join(userData, 'intelligence');
  const knowledgeUsage = new KnowledgeUsage(intelligenceDir, { log });
  const knowledgeUsageReady = knowledgeUsage.load();
  const projectRegistry = new ProjectRegistry(intelligenceDir, { log, facts: (root) => gitIdentityFacts(root) });
  const memoryStore = new MemoryStore(intelligenceDir, { log, worker: sqliteWorker });
  const memoryReady = diagnostics.span({ subsystem: 'sqlite', event: 'boot.memory_init' }, () => memoryStore.init());
  const graphPayload = isPackaged ? runtime.resource('graphify-runtime') : runtime.resource('graphify-runtime', `${process.platform}-${process.arch}`);
  const graphPython = path.join(graphPayload, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  const graphLauncher = path.join(graphPayload, 'launch.py');
  // Never launch a PATH executable or a saved override in an automatic indexer.
  const graphCommand = () => existsSync(graphPython) && existsSync(graphLauncher) ? graphPython : null;
  const graphify = new GraphifyProvider({
    command: graphCommand,
    commandArgs: ['-I', '-S', '-B', graphLauncher],
    requireVersion: TESTED_GRAPHIFY_VERSION,
    cacheRoot: path.join(intelligenceDir, 'graphs'),
    headRevision: graphHead,
    revisionStamp: graphHeadStamp,
    snapshot: snapshotCommittedCode,
    timeoutMs: 180_000,
    log
  });
  intelligence = new IntelligenceService({
    log,
    settings: () => settings.get(),
    knowledge,
    registry: projectRegistry,
    memory: memoryStore,
    graph: graphify,
    sessions: projects.knowledgeSessions,
    history: (query, sessionIds, limit, opts) => search.recall({ q: query, sessionIds, limit, strict: opts?.strict }),
    transcript: transcriptLines,
    completer: knowledgeCompleter,
    git: {
      head: async (cwd) => (await gitIdentityFacts(cwd)).head ?? null,
      resolveCommit: (cwd, revision) => gitResolveCommit(cwd, revision)
    },
    gatewayState: () => intelligenceGateway?.state() ?? { listening: false, sessions: 0 }
  });
  const intelligenceCore = intelligence;
  passiveLearning = new PassiveLearning({
    enabled: () => memoryStore.available && settings.get().intelligence?.reflection === 'local',
    session: projects.session,
    capture: async (ctx, observation, current) => {
      if (await intelligenceCore.captureLocalTurn(ctx, observation, current)) {
        pushToRenderer(currentWindow(), PUSH_CHANNELS.projectMemoryChanged, { sessionId: ctx.sessionId });
      }
    },
    failed: () => log('warn', 'intelligence: could not save a local learning note')
  });
  const graphSettings = () => resolveIntelligenceSettings(settings.get().intelligence).graphify;
  const graphSession = projects.graphSession;
  const graphScheduler = new GraphScheduler({
    enabled: () => graphSettings().enabled && graphCommand() !== null,
    refresh: async (id, signal) => {
      const meta = graphSession(id);
      if (meta) await intelligenceCore.refreshGraph({ sessionId: id, projectRoot: meta.config.projectRoot, cwd: meta.cwd }, signal);
    },
    onError: (error) => log('debug', `Graphify refresh could not be scheduled: ${describeError(error)}`)
  });
  const selectGraphSession = (id: string | null) => {
    const meta = id ? graphSession(id) : null;
    graphScheduler.select(meta?.id ?? null, meta ? JSON.stringify([normalizeRoot(meta.config.projectRoot), normalizeRoot(meta.cwd)]) : undefined);
  };
  intelligenceGateway = new IntelligenceGateway({
    log,
    enabled: () => resolveIntelligenceSettings(settings.get().intelligence).gateway,
    // Scope comes from live app state. Plans can read but not write, and widening scope only
    // queues a request. Deleting durable memory is a desktop-owner action.
    session: (sessionId) => {
      const meta = projects.intelligenceSession(sessionId);
      if (!meta) return null;
      return {
        sessionId,
        projectRoot: meta.config.projectRoot,
        cwd: meta.cwd,
        ...(meta.worktreeBranch ? { branch: meta.worktreeBranch } : {}),
        actions: meta.config.permissionMode === 'plan' ? ['read'] : ['read', 'record', 'promote'],
        allowCollections: resolveIntelligenceSettings(settings.get().intelligence).collections
      };
    },
    beginUsage: (session, tool) => knowledgeUsage.begin(session, 'agent', tool),
    call: (session, tool, args, signal, observe) => callIntelligenceTool({ intelligence: intelligenceCore, knowledge }, session, tool, args, signal, observe)
  });
  const gatewayReady = intelligenceGateway.start();
  const memoryGateway = intelligenceGateway;
  return {
    sharedGitnexus, gitnexusIndexer, knowledge, knowledgeUsage, knowledgeUsageReady, memoryStore, memoryReady,
    graphify, graphSettings, graphScheduler, selectGraphSession, intelligenceCore, passiveLearning, memoryGateway, gatewayReady
  };
}
