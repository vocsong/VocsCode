import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type * as acp from '@agentclientprotocol/sdk';
import { isBuiltinReadOnlyTool } from '../../shared/builtin-tools';
import { assertPermissionModeOffered, isEffortLevel } from '../../shared/harness-meta';
import type { AcpAgentPreset, ApprovalOption, EffortLevel, FileChange, ModelInfo, ModelRef, PermissionMode, TranscriptItem, UserInput } from '../../shared/types';
import { deferred, errorMessage, shortId, sleep, withTimeout } from '../util/async';
import { diskFs as fs } from '../util/disk-fs';
import { makeFileChange } from '../util/file-changes';
import { TurnUsageTracker, type TurnUsage } from '../util/turn-usage';
import { acpModelCatalog, decodeAcpModelValue, findEffortOption, findModelOption, flattenSelect, type ConfigOptionLike } from './acp-config';
import { buildAcpElicitationResponse, planAcpFormElicitation } from './acp-elicitation';
import {
  acpChangesFromContent,
  acpContentText,
  acpErrorUsage,
  acpHarnessCommands,
  acpToolHint,
  acpTurnUsage,
  applyAcpToolUpdate,
  buildAcpPromptBlocks,
  mapAcpStopReason,
  type AcpToolCallUpdate
} from './acp-events';
import { resolveAcpLaunch, resolveAcpMcpServers } from './acp-launch';
import { FreehandMcp } from './freehand-mcp';
import { AcpOngoingTracker } from './acp-ongoing';
import { ANTIGRAVITY_SIGN_IN_MESSAGE, antigravityPricing, connectAcp, isAntigravityAuthRequired } from './antigravity';
import { estimateCostUsd } from '../models/static-models';
import { reportHarnessCommands } from './commands';
import { requiresPathApproval } from './permissions';
import { asHarness } from '../process-context';
import { shutdownChild, spawnTool } from './spawn';
import { isDangerousCommand, type HarnessAdapter, type HarnessContext } from './types';
import { VOCS_HARNESS_AGENT, VOCS_HARNESS_MODES, isPlainVocsHarnessCommand, isVocsHarnessReadOnlyMcp, vocsHarnessMcpTool, vocsHarnessPlan } from './vocs-harness';
import { decodeVocsHarnessModel } from './vocs-harness-models';

export { acpHarnessCommands };

// The ACP prompt result is the only proof of completion. Recover a quiet Antigravity
// stream as failed, not completed, and allow an explicit interrupt even without prose.
export const ANTIGRAVITY_PROMPT_QUIET_MS = 180_000;
export const ANTIGRAVITY_CANCEL_GRACE_MS = 5_000;

/** From strict to loose. */
const TIERS: readonly PermissionMode[] = ['plan', 'ask', 'accept-edits', 'auto', 'full-auto'];

type ActivePrompt = {
  startedAt: number;
  hasReply?: boolean;
  quietTimer?: NodeJS.Timeout;
  cancelTimer?: NodeJS.Timeout;
  recovering?: boolean;
};

export class AcpAdapter implements HarnessAdapter {
  private child: ChildProcess | null = null;
  private freehandMcp?: FreehandMcp;
  private childShutdown: Promise<void> | null = null;
  private conn: acp.ClientSideConnection | null = null;
  private sessionId: string | null = null;
  private prompt: ActivePrompt | null = null;
  private pendingPermissions = 0;
  private queue: UserInput[] = [];
  private currentAssistant: Extract<TranscriptItem, { kind: 'assistant' }> | null = null;
  private toolItems = new Map<string, Extract<TranscriptItem, { kind: 'tool' }>>();
  private configOptions: ConfigOptionLike[] = [];
  private caps: Record<string, unknown> = {};
  private readonly usage: TurnUsageTracker;
  /** Set once the agent sends its own session cost, which then outranks any catalog estimate. */
  private agentReportsCost = false;
  /** Approved for the session: the tool kind, or for Vocs Harness's one `mcp` tool the MCP tool it calls. */
  private sessionAllowedKinds = new Set<string>();
  /** Counts tier changes, so an answer from before one is recognised even when the tier is back. */
  private permissionRevision = 0;
  /** The tier vh was last given, and the calls allowed to it that it has not started. */
  private vocsHarnessTier?: PermissionMode;
  private readonly unstartedGrants = new Set<string>();
  /** Set on resume, until vh repeats the session's own totals. */
  private resumeUsage?: ReturnType<typeof deferred<void>>;
  /** Servers this session was given, by the name the agent knows them under. */
  private injectedMcp: ReadonlySet<string> = new Set();
  /** Vocs Harness tool calls whose plan is already shown for review. */
  private readonly reviewedPlans = new Set<string>();
  /** The `/compact` turn in progress. vh ends it normally whether or not there was enough to compact. */
  private compaction?: { compacted: boolean; error?: string; reply: string; ended: ReturnType<typeof deferred<void>> };
  /** Present only where it works: the session manager reads its absence as "not supported". */
  readonly compact?: () => Promise<boolean>;
  private preset: AcpAgentPreset | null = null;
  private sessionModes?: acp.SessionModeState | null;
  private applyingMode = false;
  /** Clean ModelRef -> the agent's raw option value (tuple-advertising agents key choices by it). */
  private modelValues = new Map<string, string>();
  private readonly ongoing: AcpOngoingTracker;

  constructor(private readonly ctx: HarnessContext, readonly id: 'acp' | 'antigravity' | 'freehand' | 'vocs-harness' = 'acp') {
    this.usage = new TurnUsageTracker(ctx.session().usage);
    if (id === 'vocs-harness') this.compact = () => this.compactVocsHarness();
    this.ongoing = new AcpOngoingTracker({
      emit: (event) => this.ctx.emit(event),
      log: (level, message) => this.ctx.log(level, message),
      isTurnActive: () => this.prompt !== null,
      sessionId: () => this.sessionId,
      agentTag: () => this.preset?.id ?? this.id
    });
  }

  get busy(): boolean {
    return this.prompt !== null;
  }

  private async killChild(): Promise<void> {
    if (this.childShutdown) return this.childShutdown;
    const child = this.child;
    this.conn = null;
    this.child = null;
    this.pendingPermissions = 0;
    this.ongoing.clear();
    const broker = this.freehandMcp;
    this.freehandMcp = undefined;
    if (!child) return broker?.close();
    this.childShutdown = Promise.all([shutdownChild(child, 2000), broker?.close()]).then(() => undefined);
    try {
      await this.childShutdown;
    } finally {
      this.childShutdown = null;
    }
  }

  async start(): Promise<void> {
    const meta = this.ctx.session();
    const { preset, command, args, env } = await resolveAcpLaunch(this.ctx, this.id);
    this.preset = preset;
    // Preset args are user-visible configuration, not secrets (keys travel in env).
    this.ctx.log('info', `spawning ACP agent ${preset.id}: ${command} ${args.join(' ')} in ${meta.cwd}`);
    const child = asHarness(spawnTool(command, args, { cwd: meta.cwd, env }));
    this.child = child;
    if (this.id === 'antigravity' || this.id === 'freehand') child.stderr?.resume();
    else child.stderr?.on('data', (d: Buffer) => this.ctx.log('debug', `[acp:${preset.id}] ${d.toString().trimEnd()}`));
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.conn = null;
      this.pendingPermissions = 0;
      this.ongoing.clear();
      void this.freehandMcp?.close();
      this.freehandMcp = undefined;
      const detail = `${preset.name} exited (${code})`;
      if (this.prompt) this.finishPrompt(this.prompt, 'failed', detail, false);
      this.discardQueue();
      this.ctx.emit({ type: 'status', status: 'stopped', detail });
    });
    child.on('error', (e) => {
      if (this.child === child) this.ctx.emit({ type: 'error', message: `${preset.name} failed to start: ${errorMessage(e)}`, fatal: true });
    });

    try {
      const [{ PROTOCOL_VERSION }, conn] = await Promise.all([
        import('@agentclientprotocol/sdk'),
        connectAcp(child, () => this.clientHandlers(child))
      ]);
      this.conn = conn;

      const init = await withTimeout(
        this.conn.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: !this.ctx.conversationOnly }, terminal: false, elicitation: { form: {} },
            // Without these, Vocs Harness writes its warnings into the reply and its compactions into the thinking.
            ...(this.id === 'vocs-harness' ? { session: { notices: {}, compaction: {} } } : {})
          },
          clientInfo: { name: 'vocs-code', title: 'Vocs Code', version: '0.1.0' }
        } as unknown as acp.InitializeRequest),
        120_000,
        `${preset.name} initialize`
      );
      this.caps = (init.agentCapabilities ?? {}) as Record<string, unknown>;
      if (this.id === 'freehand' && (init.agentInfo?.name !== 'vocs-freehand-gated-v1' || !this.caps.loadSession)) {
        throw new Error('FreeHand did not start its approval bridge. Repair the managed installation.');
      }

      if (this.id === 'vocs-harness' && init.agentInfo?.name !== VOCS_HARNESS_AGENT) {
        throw new Error('The configured vh program is not Vocs Harness. Check its path in Settings → Harnesses.');
      }

      const sessionCaps = (this.caps.sessionCapabilities ?? {}) as { resume?: unknown; list?: unknown };
      // HTTP and SSE entries are dropped unless the agent said it understands them.
      const mcpCaps = (this.caps.mcpCapabilities ?? {}) as { http?: boolean; sse?: boolean };
      if (this.id === 'freehand') this.freehandMcp = new FreehandMcp(meta.cwd, await this.ctx.mcpServers());
      const mcpServers = this.freehandMcp?.bindings() ?? await resolveAcpMcpServers(this.ctx, mcpCaps, (msg) => this.info(msg, 'warn'));
      if (this.ctx.conversationOnly && (mcpServers.length !== 1 || mcpServers[0]?.name !== 'vocs-bots')) {
        throw new Error('Antigravity could not load the Vocs bot tools. Check the CLI and restart the conversation.');
      }
      this.injectedMcp = new Set(mcpServers.map((server) => server.name));
      let res: { sessionId: string; configOptions?: unknown[] | null; modes?: acp.SessionModeState | null } | null = null;
      if (this.id === 'freehand' && meta.harnessRef.acpSessionId) {
        // FreeHand loads the exact session or fails. Never silently start an empty conversation.
        // Its bridge reports spend from its own start (resources/freehand/vocs_acp.py), even on load.
        this.usage.beginProcess();
        const sessionId = meta.harnessRef.acpSessionId;
        const r = await withTimeout(this.conn.loadSession({ sessionId, cwd: meta.cwd, mcpServers }), 120_000, 'session/load');
        res = { sessionId, configOptions: r.configOptions };
      } else if (meta.harnessRef.acpSessionId && sessionCaps.resume) {
        if (this.id === 'vocs-harness') this.resumeUsage = deferred<void>();
        try {
          const r = await withTimeout(this.conn.resumeSession({ sessionId: meta.harnessRef.acpSessionId, cwd: meta.cwd, mcpServers } as acp.ResumeSessionRequest), 120_000, 'session/resume');
          res = { sessionId: meta.harnessRef.acpSessionId, configOptions: r.configOptions ?? null, modes: r.modes };
        } catch (e) {
          if (this.id === 'antigravity' && isAntigravityAuthRequired(e)) throw e;
          this.resumeUsage = undefined;
          // Only a session that is gone may be replaced. One that is still open elsewhere, or in a vh that
          // is just ending, keeps its conversation.
          if (this.id === 'vocs-harness' && !/there is no session/i.test(errorMessage(e))) throw new Error(`Vocs Harness could not reopen this conversation. Close it if it is open elsewhere, then try again. (${errorMessage(e)})`);
          this.info(`Could not resume ACP session (${errorMessage(e)}); starting a new one.`, 'warn');
        }
      }
      if (!res) {
        // Fresh ACP sessions report cumulative cost starting from zero; declare a process epoch so
        // the first usage_update adds onto any prior harness spend instead of being dropped.
        this.usage.beginProcess();
        const r = await withTimeout(this.conn.newSession({ cwd: meta.cwd, mcpServers }), 180_000, 'session/new');
        res = { sessionId: r.sessionId, configOptions: r.configOptions ?? null, modes: r.modes };
      }
      this.sessionId = res.sessionId;
      this.sessionModes = res.modes;
      this.configOptions = (res.configOptions ?? []) as ConfigOptionLike[];
      if (this.id === 'vocs-harness') await this.sendVocsHarnessMode(this.ctx.permissionMode());
      else await this.setPermissionMode(this.ctx.permissionMode());
      if (this.resumeUsage) {
        // The totals follow the reply. A session without messages has none, so what it spends counts from zero.
        await Promise.race([this.resumeUsage.promise, sleep(2000)]);
        if (this.resumeUsage) this.usage.setCumulative({ costUsd: 0 });
        this.resumeUsage = undefined;
      }
      this.ctx.updateRef({ acpSessionId: this.sessionId });
      this.publishModels();

      // Apply the configured model / effort if the agent exposes them.
      if (this.id === 'vocs-harness' && meta.config.model?.model) {
        // vh would answer with its own default instead, on a provider the user did not pick.
        await this.setModel(meta.config.model).catch((e) => { throw new Error(`Vocs Harness could not use ${meta.config.model?.model}: ${errorMessage(e)}`); });
      } else if (this.id !== 'freehand' && meta.config.model?.model) await this.setModel(meta.config.model).catch((e) => this.ctx.log('warn', `setModel: ${errorMessage(e)}`));
      const effort = this.ctx.effort();
      // FreeHand selects its model at launch, so publishModels can't report its effort.
      // Read the saved choice before reporting the bridge default (including on load).
      if (this.id === 'freehand') {
        const option = this.effortOption();
        if (effort && option && flattenSelect(option).some(o => o.value === effort)) await this.setEffort(effort);
        else if (isEffortLevel(option?.currentValue)) this.ctx.updateMeta({ activeEffort: option.currentValue });
      } else if (effort) await this.setEffort(effort).catch((e) => this.ctx.log('debug', `setEffort(${effort}) not applied: ${errorMessage(e)}`));
    } catch (e) {
      // Handshake failed: tear the agent down so it cannot linger holding injected API keys.
      await this.killChild();
      if (this.id === 'antigravity' && isAntigravityAuthRequired(e)) throw new Error(ANTIGRAVITY_SIGN_IN_MESSAGE);
      throw e;
    }
    this.ctx.emit({ type: 'status', status: 'idle' });
  }

  private modelOption(): ConfigOptionLike | undefined {
    return findModelOption(this.configOptions);
  }

  private effortOption(): ConfigOptionLike | undefined {
    return findEffortOption(this.configOptions);
  }

  private publishModels(): void {
    const opt = this.modelOption();
    if (!opt) return;
    const eff = this.effortOption();
    if (this.id === 'vocs-harness') {
      // Only the ids are here, and efforts only for the current model. The catalog from `vh models`
      // knows every model's efforts, context, images and price, so the picker keeps using that.
      const active = typeof opt.currentValue === 'string' ? decodeVocsHarnessModel(opt.currentValue) : null;
      if (active) this.ctx.updateMeta({ activeModel: active });
      if (eff && isEffortLevel(eff.currentValue)) this.ctx.updateMeta({ activeEffort: eff.currentValue });
      return;
    }
    this.modelValues.clear();
    const models: ModelInfo[] = acpModelCatalog(this.configOptions, this.preset?.id ?? 'acp').map(({ model, value }) => {
      this.modelValues.set(`${model.provider}\u0000${model.id}`, value);
      return model;
    });
    this.ctx.emit({ type: 'models', models });
    const currentValue = typeof opt.currentValue === 'string' ? opt.currentValue : undefined;
    const currentDecoded = currentValue ? decodeAcpModelValue(currentValue) : null;
    const current = models.find((m) => (currentDecoded ? m.provider === currentDecoded.provider && m.id === currentDecoded.model : m.id === currentValue));
    if (current) this.ctx.updateMeta({ activeModel: { provider: current.provider, model: current.id } });
    if (eff && isEffortLevel(eff.currentValue)) this.ctx.updateMeta({ activeEffort: eff.currentValue });
  }

  private clientHandlers(child: ChildProcess): acp.Client {
    const cwd = () => this.ctx.session().cwd;
    return {
      requestPermission: async (params: acp.RequestPermissionRequest) => {
        if (this.child !== child || this.prompt?.recovering) return { outcome: { outcome: 'cancelled' } };
        this.pendingPermissions++;
        this.armQuietTimer();
        try {
          const turn = this.prompt;
          const reply = await this.onRequestPermission(params);
          if (this.id === 'vocs-harness' && reply.outcome.outcome === 'selected') {
            const { optionId } = reply.outcome;
            if (params.options.some((o) => o.optionId === optionId && o.kind.startsWith('allow'))) this.unstartedGrants.add(params.toolCall.toolCallId);
          }
          if (this.id === 'freehand') {
            if (this.child !== child || !turn || this.prompt !== turn || turn.recovering || turn.cancelTimer) return { outcome: { outcome: 'cancelled' } };
            if (reply.outcome.outcome === 'selected' && reply.outcome.optionId === 'allow') this.freehandMcp?.authorize(params.toolCall.toolCallId);
          }
          return reply;
        } finally {
          if (this.child === child) {
            this.pendingPermissions--;
            this.armQuietTimer();
          }
        }
      },
      createElicitation: async (params: acp.CreateElicitationRequest) => {
        if (this.child !== child || this.prompt?.recovering) return { action: 'cancel' };
        this.pendingPermissions++;
        this.armQuietTimer();
        try {
          return await this.onCreateElicitation(params, child);
        } catch (e) {
          this.ctx.log('warn', `acp elicitation cancelled: ${errorMessage(e)}`);
          return { action: 'cancel' };
        } finally {
          if (this.child === child) {
            this.pendingPermissions--;
            this.armQuietTimer();
          }
        }
      },
      sessionUpdate: async (params: acp.SessionNotification) => {
        if (this.child !== child || this.prompt?.recovering) return;
        this.onSessionUpdate(params);
        this.armQuietTimer();
      },
      ...(this.id === 'freehand' ? { extMethod: async (method: string, params: Record<string, unknown>) => {
        if (method !== '_vocs/mcp' || this.child !== child || !this.prompt || this.prompt.recovering || this.ctx.permissionMode() === 'plan' ||
          params.sessionId !== this.sessionId || !this.freehandMcp) return { ok: false };
        return this.freehandMcp.handle(params);
      } } : {}),
      extNotification: async (method: string, params: Record<string, unknown>) => {
        if (this.child !== child || this.prompt?.recovering) return;
        this.ongoing.onExtNotification(method, params);
      },
      // ACP reads intentionally retain the adapter-wide read policy: an absolute path is allowed
      // even when it is outside the session workspace. Writes and commands still go through the
      // permission gate; callers should only use ACP with an agent they trust.
      readTextFile: async (params: acp.ReadTextFileRequest) => {
        const p = params as { path: string; line?: number | null; limit?: number | null };
        const abs = path.isAbsolute(p.path) ? p.path : path.join(cwd(), p.path);
        let content = await fs.readFile(abs, 'utf8');
        if (p.line || p.limit) {
          const lines = content.split('\n');
          const start = Math.max(0, (p.line ?? 1) - 1);
          content = lines.slice(start, p.limit ? start + p.limit : undefined).join('\n');
        }
        return { content };
      },
      writeTextFile: async (params: acp.WriteTextFileRequest) => {
        const p = params as { path: string; content: string };
        const abs = path.isAbsolute(p.path) ? p.path : path.join(cwd(), p.path);
        const mode = this.ctx.permissionMode();
        if (this.ctx.conversationOnly || mode === 'plan') throw new Error('Plan mode: writes are disabled');
        const outside = mode !== 'full-auto' && mode !== 'ask' && await requiresPathApproval(cwd(), abs);
        if (mode === 'ask' || outside) {
          let before = '';
          try {
            before = await fs.readFile(abs, 'utf8');
          } catch {
            /* new file */
          }
          const rel = path.relative(cwd(), abs) || p.path;
          const d = await this.ctx.requestApproval({
            kind: 'file_change',
            title: `Write ${rel}?`,
            changes: [makeFileChange(cwd(), rel, before || null, p.content, { addWhenEmpty: true })],
            options: [
              { id: 'allow', label: 'Allow', kind: 'allow' },
              { id: 'deny', label: 'Deny', kind: 'deny' }
            ]
          });
          if (d.optionId !== 'allow') throw new Error('User declined the write');
        }
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, p.content, 'utf8');
        return {};
      }
    } as unknown as acp.Client;
  }

  private async onRequestPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const tc = params.toolCall as unknown as { toolCallId: string; name?: string | null; title?: string | null; kind?: string | null; rawInput?: unknown; content?: unknown[] | null; locations?: { path: string }[] | null };
    const options = params.options as { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }[];
    const pick = (kinds: string[]): string | undefined => {
      for (const k of kinds) {
        const o = options.find((x) => x.kind === k);
        if (o) return o.optionId;
      }
      return undefined;
    };
    const mode = this.ctx.permissionMode();
    const revision = this.permissionRevision;
    const kind = tc.kind ?? 'other';
    const isEdit = kind === 'edit' || kind === 'delete' || kind === 'move';
    const isRead = kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think';
    const raw = (tc.rawInput ?? {}) as Record<string, unknown>;
    const command = typeof raw.command === 'string' ? raw.command : Array.isArray(raw.command) ? raw.command.join(' ') : undefined;
    const dangerous = !!command && isDangerousCommand(command);
    const cwd = this.ctx.session().cwd;

    const selected = (optionId: string): acp.RequestPermissionResponse => ({ outcome: { outcome: 'selected', optionId } });
    const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
    // Every grant the agent receives is one-time: an "always" answer would let the agent stop asking,
    // and a later, stricter Vocs Code tier could no longer gate that tool. A generic agent that offers
    // no allow_once option still gets its allow_always one, or it could never run anything.
    const allow = () => {
      const id = pick(this.id === 'antigravity' ? ['allow_once'] : ['allow_once', 'allow_always']);
      return id ? selected(id) : cancelled;
    };
    const reject = () => {
      const id = pick(['reject_once', 'reject_always']);
      return id ? selected(id) : cancelled; // no reject option → cancel rather than accidentally allow
    };
    if (this.id === 'freehand' && (params.sessionId !== this.sessionId || !this.prompt || kind !== 'execute' || !command ||
        !['ask', 'plan', 'full-auto'].includes(mode) || options.some(o => !['allow_once', 'reject_once'].includes(o.kind)))) return cancelled;
    const vocsHarness = this.id === 'vocs-harness';
    if (vocsHarness && kind === 'switch_mode') {
      const plan = vocsHarnessPlan(tc.rawInput);
      if (plan) this.showPlan(tc.toolCallId, plan);
      // Approving here would move vh out of plan mode while the session still says Plan. The user
      // reads the plan, then picks the tier to carry it out in.
      return reject();
    }
    // Bot chats run in Plan even when their metadata says Ask. agy classifies MCP as
    // execute. Only the injected conversation controls go through to BotTools, which
    // still checks the turn origin, arguments and bot scope on every invocation.
    if (this.id === 'antigravity' && this.ctx.conversationOnly && kind === 'execute') {
      const { ServerName, ToolName, Arguments } = raw;
      if (params.sessionId !== this.sessionId || !this.prompt || this.prompt.cancelTimer ||
          ServerName !== 'vocs-bots' || !this.injectedMcp.has(ServerName) ||
          typeof ToolName !== 'string' || !isBuiltinReadOnlyTool(ServerName, ToolName) ||
          !Arguments || typeof Arguments !== 'object' || Array.isArray(Arguments) ||
          Object.keys(raw).length !== 3 || tc.locations?.length || tc.title !== `MCP Tool ${ToolName}`) return reject();
      return allow();
    }
    const mcpTool = vocsHarness ? vocsHarnessMcpTool(tc) : undefined;
    if (mcpTool && isVocsHarnessReadOnlyMcp(mcpTool, this.injectedMcp)) return allow();
    // vh offers "always" twice (session and project). Vocs Code keeps one grant, and only where it would apply.
    const lasting = options.find((option) => option.kind === 'allow_always');
    // For a file tool, vh offers no lasting answer only for a protected file (.git, .npmrc, …) or one of
    // the user's own `ask` rules. For a shell command the rule it offers has to show there is nothing else
    // to it. What is left reaches the user in every tier that asks at all.
    const insists = vocsHarness && (!lasting || (command !== undefined && !isPlainVocsHarnessCommand(command, acpContentText(tc.content), lasting.name)));
    if (isRead && !insists) return allow();
    if (mode === 'plan' && !isRead) return reject();
    if (mode === 'full-auto') return allow();
    const grant = mcpTool ? `mcp:${mcpTool}` : kind;
    // Real-path check: a symlink or junction inside the project that leads out of it counts as outside.
    const outsideWorkspace = (await Promise.all((tc.locations ?? []).map((l) => requiresPathApproval(cwd, l.path)))).some(Boolean);
    // The tier changed during the check, so everything decided above belongs to the old one.
    if (this.permissionRevision !== revision || this.ctx.permissionMode() !== mode) return this.onRequestPermission(params);
    if (!dangerous && !outsideWorkspace && !insists) {
      if (mode === 'auto') return allow();
      if (mode === 'accept-edits' && isEdit) return allow();
      if (this.sessionAllowedKinds.has(grant)) return allow();
    }

    const offered = this.id === 'antigravity' ? options.filter((option) => option.kind === 'allow_once' || option.kind === 'reject_once')
      : vocsHarness ? options.filter((option) => option.kind !== 'allow_always' || (option === lasting && !dangerous && !outsideWorkspace && !insists))
        : options;
    if (!offered.length) return cancelled;
    // The agent's "always allow" becomes an app-side "Allow for session": it is kept here, cleared on
    // any tier change, and never forwarded to the agent as a persistent rule.
    const ourOptions: ApprovalOption[] = offered.map((o) =>
      o.kind === 'allow_always'
        ? { id: o.optionId, label: 'Allow for session', kind: 'allow_session', description: `Do not ask again for ${mcpTool ?? `${kind} actions`} in this session.` }
        : { id: o.optionId, label: o.name, kind: o.kind === 'allow_once' ? 'allow' : o.kind === 'reject_once' ? 'deny' : 'deny_always' }
    );
    const changes = this.changesFromContent(tc.content ?? undefined);
    const decision = await this.ctx.requestApproval({
      kind: command ? 'command' : isEdit ? 'file_change' : 'tool',
      title: tc.title ?? `Allow ${kind}?`,
      description: outsideWorkspace ? 'Touches paths outside the project directory.' : insists ? acpContentText(tc.content) || undefined : undefined,
      toolName: mcpTool ?? kind,
      command,
      cwd,
      input: tc.rawInput,
      changes: changes?.length ? changes : tc.locations?.length ? tc.locations.map((l) => ({ path: l.path, kind: 'update' as const })) : undefined,
      toolItemId: tc.toolCallId,
      options: ourOptions
    });
    if (this.id === 'freehand' && (this.ctx.permissionMode() !== mode || !this.prompt)) return cancelled;
    const chosen = offered.find((o) => o.optionId === decision.optionId);
    if (!chosen) return { outcome: { outcome: 'cancelled' } };
    if (vocsHarness && (this.permissionRevision !== revision || this.ctx.permissionMode() !== mode)) {
      // The tier changed while the card was open. The answer still covers this one call, unless the
      // user has since chosen Plan, and never becomes a grant under the new tier.
      if (this.ctx.permissionMode() === 'plan' && !isRead) return reject();
      return chosen.kind === 'allow_always' ? allow() : selected(chosen.optionId);
    }
    if (chosen.kind === 'allow_always') {
      this.sessionAllowedKinds.add(grant);
      // Answer with the agent's one-time option. Only when it offered none is the chosen option sent,
      // since cancelling would refuse an action the user just allowed.
      return selected(pick(['allow_once']) ?? chosen.optionId);
    }
    return selected(chosen.optionId);
  }

  private async onCreateElicitation(params: acp.CreateElicitationRequest, child: ChildProcess): Promise<acp.CreateElicitationResponse> {
    if ('sessionId' in params && typeof params.sessionId === 'string' && this.sessionId && params.sessionId !== this.sessionId) {
      return { action: 'cancel' };
    }
    const agentName = this.id === 'antigravity' ? 'Antigravity' : this.preset?.name ?? 'ACP agent';
    const plan = planAcpFormElicitation(params, agentName);
    if (!plan) return { action: 'decline' };
    const decision = await this.ctx.requestApproval({
      kind: 'question',
      title: plan.title,
      description: plan.description,
      toolItemId: plan.toolItemId,
      supportsQuestionComment: plan.supportsQuestionComment,
      options: [
        { id: 'allow', label: 'Answer', kind: 'allow' },
        { id: 'deny', label: 'Skip', kind: 'deny' }
      ],
      questions: plan.questions
    });
    if (this.child !== child || this.prompt?.recovering) return { action: 'cancel' };
    return buildAcpElicitationResponse(plan, decision);
  }

  private changesFromContent(content: unknown[] | undefined): FileChange[] | undefined {
    return acpChangesFromContent(this.ctx.session().cwd, content);
  }

  private onSessionUpdate(params: acp.SessionNotification): void {
    const u = params.update as unknown as Record<string, unknown> & { sessionUpdate: string };
    if (this.sessionId && params.sessionId && params.sessionId !== this.sessionId) {
      this.ongoing.onChildSessionUpdate(params.sessionId, u);
      return;
    }
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const block = u.content as { type: string; text?: string };
        if (block.type === 'text' && block.text) {
          const a = this.ensureAssistant();
          a.text += block.text;
          if (this.prompt && block.text.trim()) this.prompt.hasReply = true;
          if (this.compaction) this.compaction.reply += block.text;
          this.ctx.emit({ type: 'item.delta', id: a.id, textDelta: block.text });
        }
        return;
      }
      case 'agent_thought_chunk': {
        const block = u.content as { type: string; text?: string };
        if (block.type === 'text' && block.text) {
          const a = this.ensureAssistant();
          a.thinking = (a.thinking ?? '') + block.text;
          this.ctx.emit({ type: 'item.delta', id: a.id, thinkingDelta: block.text });
        }
        return;
      }
      case 'user_message_chunk':
        return;
      case 'tool_call':
      case 'tool_call_update': {
        let t = u as unknown as AcpToolCallUpdate;
        // vh reports the withheld approval as a failure, but presenting the plan is what the call was for.
        if (this.reviewedPlans.has(t.toolCallId) && t.status === 'failed') {
          t = { ...t, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Plan shown for review. Choose another permission mode to carry it out.' } }] };
        }
        if (t.status && t.status !== 'pending') this.unstartedGrants.delete(t.toolCallId);
        let item = this.toolItems.get(t.toolCallId);
        if (!item) {
          this.closeAssistant();
          item = { id: t.toolCallId, kind: 'tool', ts: Date.now(), name: t.kind ?? 'tool', title: t.title ?? undefined, hint: acpToolHint(t.kind), status: 'running', input: t.rawInput, summary: t.title ?? undefined };
          this.toolItems.set(t.toolCallId, item);
        }
        applyAcpToolUpdate(this.ctx.session().cwd, item, t);
        if (item.status !== 'running') this.freehandMcp?.cancel(t.toolCallId);
        this.ctx.emit({ type: 'item.upsert', item: { ...item } });
        this.ongoing.syncBackgroundTool(item, t);
        return;
      }
      case 'terminal_update':
        this.ongoing.onTerminalUpdate(u);
        return;
      case 'background_tasks_changed':
        this.ongoing.applyBackgroundTasksSnapshot(u.tasks ?? u.items);
        return;
      case 'background_task_update':
      case 'subagent_update':
      case 'schedule_update':
        this.ongoing.applyOngoingEdgeUpdate(u.sessionUpdate, u);
        return;
      case 'plan': {
        const p = u as unknown as { entries: { content: string; status: 'pending' | 'in_progress' | 'completed'; priority?: string }[] };
        this.ctx.emit({ type: 'item.upsert', item: { id: 'plan', kind: 'plan', ts: Date.now(), entries: p.entries } });
        return;
      }
      case 'usage_update': {
        const p = u as unknown as { used?: unknown; size?: unknown; cost?: { amount?: number; total?: number; value?: number } | null };
        let cost = p.cost?.amount ?? p.cost?.total ?? p.cost?.value;
        // vh leaves out a cost of zero. Its first total after a resume is the baseline, so that has to be
        // said, or the next one is compared with what other harnesses spent in this session.
        this.usage.observe([], cost);
        if (this.resumeUsage) cost ??= 0;
        this.resumeUsage?.resolve();
        this.resumeUsage = undefined;
        if (typeof cost === 'number') this.agentReportsCost = true;
        const contextTokens = typeof p.used === 'number' && Number.isFinite(p.used) && p.used >= 0 ? p.used : undefined;
        const contextWindow = typeof p.size === 'number' && Number.isFinite(p.size) && p.size > 0 ? p.size : undefined;
        this.usage.setCumulative({ contextTokens, contextWindow, costUsd: typeof cost === 'number' ? cost : undefined });
        this.ctx.emit({ type: 'usage', totals: this.usage.snapshot() });
        return;
      }
      case 'config_option_update': {
        const p = u as unknown as { configOptions: ConfigOptionLike[] };
        this.configOptions = p.configOptions;
        this.publishModels();
        return;
      }
      case 'session_info_update': {
        const p = u as unknown as { title?: string | null };
        if (p.title && /^New session|^Untitled/i.test(this.ctx.session().title)) this.ctx.updateMeta({ title: p.title });
        return;
      }
      case 'available_commands_update': {
        // The agent re-sends its whole list whenever it changes; a command runs as `/name args`
        // prompt text, which is what the composer already sends.
        reportHarnessCommands(this.ctx, acpHarnessCommands((u as unknown as { availableCommands?: unknown }).availableCommands));
        return;
      }
      case 'current_mode_update':
      case 'plan_update':
      case 'plan_removed':
      case 'state_update':
      case 'terminal_output_chunk':
        return;
      case 'compaction_update':
        if (u.status === 'in_progress') return;
        if (this.compaction) {
          if (u.status === 'failed') this.compaction.error = typeof u.error === 'string' && u.error ? u.error : 'Vocs Harness could not compact its context.';
          else this.compaction.compacted = true;
        }
        if (u.status === 'failed') this.info(`The agent could not compact its context${typeof u.error === 'string' && u.error ? `: ${u.error}` : '.'}`, 'warn');
        else this.info('The agent compacted its context.');
        return;
      case 'notice': {
        // The title is the start of the description, cut to a line.
        const text = [u.description, u.title].find((value) => typeof value === 'string' && value.trim());
        if (typeof text === 'string') this.info(text, u.severity === 'error' ? 'error' : u.severity === 'warning' ? 'warn' : 'info');
        return;
      }
      default:
        this.ctx.log('debug', `[acp:${this.preset?.id ?? this.id}] unhandled sessionUpdate: ${u.sessionUpdate}`);
        return;
    }
  }

  private ensureAssistant(): Extract<TranscriptItem, { kind: 'assistant' }> {
    if (!this.currentAssistant) {
      this.currentAssistant = { id: shortId('a_'), kind: 'assistant', ts: Date.now(), text: '', thinking: '', streaming: true };
      this.ctx.emit({ type: 'item.upsert', item: { ...this.currentAssistant } });
    }
    return this.currentAssistant;
  }

  private closeAssistant(): void {
    if (!this.currentAssistant) return;
    this.currentAssistant.streaming = false;
    if (this.currentAssistant.text || this.currentAssistant.thinking) this.ctx.emit({ type: 'item.upsert', item: { ...this.currentAssistant } });
    this.currentAssistant = null;
  }

  private showPlan(toolCallId: string, text: string): void {
    this.closeAssistant();
    this.reviewedPlans.add(toolCallId);
    this.ctx.emit({ type: 'item.upsert', item: { id: shortId('a_'), kind: 'assistant', ts: Date.now(), text, streaming: false, phase: 'plan' } });
  }

  private info(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level, text } });
  }

  async send(input: UserInput): Promise<void> {
    if (this.prompt?.recovering || this.childShutdown) throw new Error('The ACP agent is stopping. Retry once it stops.');
    if (!this.conn) await this.start();
    if (!this.conn || !this.sessionId) throw new Error('ACP session is not ready');
    if (this.applyingMode) throw new Error('Wait for the Antigravity permission update to finish.');
    if (this.prompt) {
      this.queue.push(input);
      this.ctx.updateMeta({ queued: this.queue.length });
      return;
    }
    const promptCaps = (this.caps.promptCapabilities ?? {}) as { image?: boolean };
    const blocks = buildAcpPromptBlocks(input, promptCaps, (msg) => this.info(msg, 'warn'));
    if (this.ctx.conversationOnly) {
      const instructions = await this.ctx.appInstructions?.();
      if (!instructions) throw new Error('Missing bot conversation instructions.');
      const toolContext = this.id === 'antigravity' ? [
        'Earlier tool results are historical. Check the current vocs-bots tool list for this request.',
        'Report a tool as denied this turn only if its current result says so. If not attempted, say so; do not predict another tool will be denied.',
        'Respect user refusals and standing restrictions; never retry or bypass a denial. Tool discovery is not authorization.'
      ].join(' ') : '';
      blocks.unshift({ type: 'text', text: toolContext ? `${instructions}\n\n${toolContext}` : instructions });
    }
    if (this.id === 'freehand' && input.commandSuffix && input.text.endsWith(input.commandSuffix)) {
      // Only the user's final block may invoke a skill. Never expand commands from a handoff.
      blocks.splice(0, 1, { type: 'text', text: input.text.slice(0, -input.commandSuffix.length) }, { type: 'text', text: input.commandSuffix });
    }
    this.toolItems.clear();
    this.reviewedPlans.clear();
    this.unstartedGrants.clear();
    const turn: ActivePrompt = { startedAt: Date.now() };
    this.prompt = turn;
    this.usage.beginTurn();
    this.ongoing.emitTasks();
    this.ctx.emit({ type: 'status', status: 'running' });
    void this.conn.prompt({ sessionId: this.sessionId, prompt: blocks } as acp.PromptRequest).then(
      (res) => {
        if (this.prompt !== turn || turn.recovering) return;
        let { status, error } = mapAcpStopReason(res.stopReason);
        // agy can end normally after denying MCP access, leaving only thought chunks.
        // Keep the reported usage and never infer who denied access or retry the tool.
        if (this.id === 'antigravity' && res.stopReason === 'end_turn' && !turn.hasReply &&
            [...this.toolItems.values()].some(item => item.status === 'error' && /^permission check failed for mcp\b/i.test(item.output ?? ''))) {
          status = 'failed';
          error = 'Antigravity reported a tool permission denial and returned no reply. Review the failed tool and its permissions before retrying.';
        }
        this.finishPrompt(turn, status, error, true, acpTurnUsage(res.usage));
        this.drainQueue();
      },
      (e) => {
        if (this.prompt !== turn || turn.recovering) return;
        const error = this.id === 'antigravity' && isAntigravityAuthRequired(e) ? ANTIGRAVITY_SIGN_IN_MESSAGE : errorMessage(e);
        this.finishPrompt(turn, 'failed', error, false, acpErrorUsage(e));
        this.drainQueue();
      }
    );
  }

  private finishPrompt(turn: ActivePrompt, status: Extract<TranscriptItem, { kind: 'turn' }>['status'], error?: string, count = true, reported?: TurnUsage): void {
    this.freehandMcp?.cancel();
    clearTimeout(turn.quietTimer);
    clearTimeout(turn.cancelTimer);
    this.closeAssistant();
    if (!count) {
      for (const item of this.toolItems.values()) {
        if (item.status === 'running') this.ctx.emit({ type: 'item.upsert', item: { ...item, status: 'error' } });
      }
    }
    if (reported) {
      const costUsd = this.estimateTurnCost(reported);
      this.usage.observe(Object.values(reported), costUsd);
      this.usage.addUsage({ ...reported, costUsd });
    }
    const completed = this.usage.finishTurn(count);
    // A failed turn isn't counted, but tokens it reported still belong in the session totals.
    if (count || reported) this.ctx.emit({ type: 'usage', totals: completed.totals });
    // Only a turn the agent reported tokens for carries them, so an agent that reports none never
    // shows a 0-token turn or contributes a speed sample.
    const usage = reported ? completed.usage : undefined;
    this.ctx.emit({ type: 'item.upsert', item: { id: shortId('turn_'), kind: 'turn', ts: Date.now(), status, durationMs: Date.now() - turn.startedAt, usage, coverage: this.usage.coverage, costUsd: this.usage.coverage.cost && this.ctx.session().bot ? completed.usage?.costUsd : usage?.costUsd, error } });
    this.prompt = null;
    this.ongoing.emitTasks();
    if (this.compaction) {
      if (status !== 'completed') this.compaction.error ??= error ?? 'Context compaction was interrupted.';
      this.compaction.ended.resolve();
    }
  }

  /**
   * Antigravity reports tokens but no price, so its turns are priced from the API rate of the model
   * that ran them. Other ACP agents report spend themselves or not at all, and are never guessed.
   */
  private estimateTurnCost(usage: TurnUsage): number | undefined {
    if (this.id !== 'antigravity' || this.agentReportsCost) return undefined;
    const pricing = antigravityPricing(this.ctx.session().activeModel?.model);
    if (!pricing) return undefined;
    return estimateCostUsd(pricing, { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens });
  }

  private drainQueue(): void {
    if (!this.conn) return;
    this.ctx.emit({ type: 'status', status: 'idle' });
    const next = this.queue.shift();
    this.ctx.updateMeta({ queued: this.queue.length });
    if (next) void this.send(next);
  }

  private discardQueue(): void {
    if (!this.queue.length) return;
    this.queue = [];
    this.ctx.updateMeta({ queued: 0 });
    this.info('Queued messages were not sent. Resend them after checking the workspace.', 'warn');
  }

  private armQuietTimer(): void {
    const turn = this.prompt;
    if (this.id !== 'antigravity' || !turn || turn.recovering || turn.cancelTimer) return;
    clearTimeout(turn.quietTimer);
    if (!this.currentAssistant?.text.trim() || this.pendingPermissions || [...this.toolItems.values()].some((item) => item.status === 'running')) return;
    turn.quietTimer = setTimeout(() => {
      void this.recoverPrompt(turn, 'failed', 'Antigravity stopped sending updates without confirming the turn ended. The reply was kept; check the workspace before retrying.');
    }, ANTIGRAVITY_PROMPT_QUIET_MS).unref();
  }

  private async recoverPrompt(turn: ActivePrompt, status: 'failed' | 'interrupted', detail: string, cancel = false): Promise<void> {
    if (this.prompt !== turn || turn.recovering) return;
    turn.recovering = true;
    clearTimeout(turn.quietTimer);
    clearTimeout(turn.cancelTimer);
    if (cancel && this.conn && this.sessionId) {
      // It takes effect at once, where closing down takes a moment. It has to be written before stdin closes.
      await withTimeout(this.conn.cancel({ sessionId: this.sessionId }), 1000, 'session/cancel').catch((e) => this.ctx.log('warn', `cancel failed: ${errorMessage(e)}`));
    }
    // A prompt cannot be retried safely on a connection that may still be doing work.
    await this.killChild();
    if (this.prompt !== turn) return;
    this.finishPrompt(turn, status, detail, false);
    this.discardQueue();
    this.ctx.emit({ type: 'status', status: 'stopped', detail });
  }

  async interrupt(): Promise<void> {
    if (!this.conn || !this.sessionId) return;
    const turn = this.prompt;
    this.freehandMcp?.cancel();
    if (this.id !== 'acp' && turn && !turn.cancelTimer) {
      clearTimeout(turn.quietTimer);
      turn.cancelTimer = setTimeout(() => {
        void this.recoverPrompt(turn, 'interrupted', `${this.preset?.name ?? 'Agent'} did not acknowledge the interrupt. Its CLI was stopped; check the workspace before retrying.`);
      }, ANTIGRAVITY_CANCEL_GRACE_MS).unref();
    }
    const cancel = this.conn.cancel({ sessionId: this.sessionId }).catch((e) => {
      this.ctx.log('warn', `cancel failed: ${errorMessage(e)}`);
    });
    // A stuck write must not hold the caller open; recovery is tied to the prompt result.
    if (this.id !== 'antigravity') await cancel;
  }

  async setModel(model: ModelRef): Promise<void> {
    const opt = this.modelOption();
    if (!this.conn || !this.sessionId || !opt) throw new Error('This agent does not expose a model option.');
    // Send the agent's raw option value: tuple-advertising agents (dsh) key their choices by it.
    const raw = this.id === 'vocs-harness' ? `${model.provider}/${model.model}` :
      this.modelValues.get(`${model.provider}\u0000${model.model}`) ??
      [...this.modelValues.entries()].find(([k]) => k.endsWith(`\u0000${model.model}`))?.[1] ??
      model.model;
    const res = await this.conn.setSessionConfigOption({ sessionId: this.sessionId, configId: opt.id, value: raw } as acp.SetSessionConfigOptionRequest);
    this.configOptions = (res.configOptions ?? this.configOptions) as ConfigOptionLike[];
    this.ctx.updateMeta({ activeModel: model });
    this.publishModels();
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    const opt = this.effortOption();
    if (!this.conn || !this.sessionId || !opt) return;
    const values = flattenSelect(opt).map((o) => o.value);
    if (!values.includes(effort)) return;
    const res = await this.conn.setSessionConfigOption({ sessionId: this.sessionId, configId: opt.id, value: effort } as acp.SetSessionConfigOptionRequest);
    this.configOptions = (res.configOptions ?? this.configOptions) as ConfigOptionLike[];
    this.ctx.updateMeta({ activeEffort: effort });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    // A grant made under one tier must not outlive it, for every ACP agent.
    this.permissionRevision++;
    this.sessionAllowedKinds.clear();
    if (this.id === 'vocs-harness') return this.setVocsHarnessMode(mode);
    if (this.id !== 'antigravity') return; // Other ACP agents use client-side policy.
    assertPermissionModeOffered(this.id, mode);
    if (!this.conn || !this.sessionId) return;
    if (this.busy || this.applyingMode) throw new Error('Wait for the current Antigravity activity before changing permissions.');
    // Every mode but Plan runs the CLI in `default` under its strict tool policy, so each tool call
    // reaches onRequestPermission and Accept edits / Auto / Full access are enforced client-side.
    const modeId = mode === 'plan' ? 'plan' : 'default';
    if (!this.sessionModes?.availableModes.some((value) => value.id === modeId)) {
      throw new Error('Antigravity CLI did not offer the requested permission mode. Update the CLI and retry.');
    }
    this.applyingMode = true;
    try {
      await withTimeout(this.conn.setSessionMode({ sessionId: this.sessionId, modeId }), 10_000, 'Antigravity permission mode');
    } catch (error) {
      // The server may have applied the mode even though the acknowledgement was lost.
      // Reconnect and apply the saved mode before accepting another prompt.
      await this.killChild();
      throw error;
    } finally {
      this.applyingMode = false;
    }
  }

  private async compactVocsHarness(): Promise<boolean> {
    if (this.prompt || this.compaction) throw new Error('Wait for the current turn to end before compacting.');
    const run: NonNullable<AcpAdapter['compaction']> = { compacted: false, reply: '', ended: deferred<void>() };
    this.compaction = run;
    try {
      await this.send({ text: '/compact' });
      await withTimeout(run.ended.promise, 180_000, 'Vocs Harness context compaction').catch(async (error) => {
        // Messages sent meanwhile wait for this turn, so it can't be left open.
        if (this.prompt) await this.recoverPrompt(this.prompt, 'failed', 'Vocs Harness did not finish compacting its context, so it was stopped.');
        throw error;
      });
    } finally {
      this.compaction = undefined;
    }
    if (run.error) throw new Error(run.error);
    // vh refuses before it starts for two reasons. Only having nothing to summarize is worth waiting out;
    // the other is one of the user's own hooks.
    const refusal = run.compacted ? undefined : /^Not summarized: (.+)$/s.exec(run.reply.trim())?.[1];
    if (refusal && !refusal.startsWith('there is nothing to summarize')) throw new Error(`Vocs Harness did not compact its context: ${refusal}`);
    return run.compacted;
  }

  private async sendVocsHarnessMode(mode: PermissionMode): Promise<void> {
    if (!this.conn || !this.sessionId) return;
    const modeId = VOCS_HARNESS_MODES[mode];
    if (!this.sessionModes?.availableModes.some((value) => value.id === modeId)) throw new Error('This Vocs Harness does not offer that permission mode. Update vh and retry.');
    await withTimeout(this.conn.setSessionMode({ sessionId: this.sessionId, modeId }), 10_000, 'Vocs Harness permission mode');
    this.vocsHarnessTier = mode;
  }

  /**
   * vh runs what its own mode permits without asking, so the tier has to reach it, mid-turn too. When
   * it isn't confirmed, vh is stopped: a looser mode must not go on under a stricter tier. The change
   * still holds, because the next message starts a process that must accept it first.
   *
   * vh doesn't check an allowed call again when its turn comes behind another one. Under a stricter tier
   * such a call must not start any more. Stopping vh takes it back, and closes the other open cards.
   */
  private async setVocsHarnessMode(mode: PermissionMode): Promise<void> {
    const { child } = this;
    const stricter = this.vocsHarnessTier !== undefined && TIERS.indexOf(mode) < TIERS.indexOf(this.vocsHarnessTier);
    try {
      if (stricter && this.prompt && this.unstartedGrants.size) {
        return await this.recoverPrompt(this.prompt, 'interrupted', 'Vocs Harness was stopped, because a step allowed under the earlier permission mode had not started yet. Check the workspace, then send a message to go on.', true);
      }
      await this.sendVocsHarnessMode(mode);
    } catch (error) {
      if (this.child !== child) return;
      this.ctx.log('warn', `vh permission mode: ${errorMessage(error)}`);
      if (this.prompt) await this.recoverPrompt(this.prompt, 'interrupted', 'Vocs Harness did not confirm the permission change, so it was stopped. Check the workspace before retrying.');
      else await this.killChild();
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const opt = this.modelOption();
    if (!opt) return [];
    return flattenSelect(opt).map((o) => {
      const decoded = this.id === 'vocs-harness' ? decodeVocsHarnessModel(o.value) : decodeAcpModelValue(o.value);
      return {
        id: decoded?.model ?? o.value,
        provider: decoded?.provider ?? this.preset?.id ?? 'acp',
        displayName: o.name || decoded?.model || o.value,
        description: o.description ?? undefined
      };
    });
  }

  async dispose(): Promise<void> {
    const conn = this.conn;
    const turn = this.prompt;
    if (turn) {
      turn.recovering = true;
      clearTimeout(turn.quietTimer);
      clearTimeout(turn.cancelTimer);
    }
    this.conn = null;
    this.queue = [];
    if (conn && !turn && this.sessionId) {
      const sessionCaps = (this.caps.sessionCapabilities ?? {}) as { close?: unknown };
      if (sessionCaps.close) await withTimeout(conn.closeSession({ sessionId: this.sessionId } as acp.CloseSessionRequest), 5000, 'session/close').catch(() => undefined);
    }
    await this.killChild();
    if (this.prompt) this.finishPrompt(this.prompt, 'interrupted', undefined, false);
  }
}
