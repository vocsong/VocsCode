/** The adapter contract every harness implements, plus the dangerous-command patterns they all gate on. */
import type { ReviewGate } from '../review/gate';
import type {
  ApprovalDecision,
  ApprovalRequest,
  AppSettings,
  EffortLevel,
  HarnessId,
  HarnessRef,
  ModelInfo,
  ModelRef,
  PermissionMode,
  SessionEvent,
  SessionMeta,
  UserInput
} from '../../shared/types';
import type { AgentTypeInfo } from '../../shared/subagents';
import type { ObservedSubscriptionWindow } from '../../shared/subscription-usage';
import type { RuntimeResolver } from '../runtime';
import type { ResolvedServer } from '../mcp/effective';

export type ApprovalDraft = Omit<ApprovalRequest, 'id' | 'sessionId' | 'harness' | 'createdAt'>;

/** Everything an adapter needs from the host. No Electron types so adapters stay testable in Node. */
/** `route`: the address the user agreed the code may go to. A launch that would use another one fails. */
export interface ReviewContext { gate: ReviewGate; prompt: string; route: string }

export interface HarnessContext {
  readonly sessionId: string;
  /** Live snapshot of the session metadata (read-only for adapters). */
  session(): SessionMeta;
  settings(): AppSettings;
  runtime: RuntimeResolver;
  /** Per-session scratch/storage directory. */
  sessionDir: string;
  /** Isolated per-session temp directory (`<sessionDir>/tmp`) injected as `TMPDIR`/`TEMP`/`TMP`. */
  readonly tempDir?: string;
  permissionMode(): PermissionMode;
  /** A bot's conversation: it reads and uses the bot's own tools, and never changes anything itself. */
  readonly conversationOnly?: boolean;
  /** A bot's job: its questions go in its reply, for the bot to answer, so it has no tool to ask the user with. */
  readonly reportsToBot?: boolean;
  /** Host rechecks the bound compute job before every restricted tool invocation. */
  readonly authorizeCompute?: () => void;
  /** A review: every tool call goes through this gate, whatever the permission mode, and it is told only this. Nothing of the user, the project or the app is added. */
  readonly review?: ReviewContext;
  /**
   * The app's own instruction layer for this session's harness: the shared file plus this
   * harness family's addition. Read live, so a new session picks up an edit without a restart.
   * Absent in hosts that do not run the layer (tests, minimal embeddings).
   */
  appInstructions?(): Promise<string | undefined>;
  effort(): EffortLevel | undefined;
  getApiKey(providerId: string): Promise<string | undefined>;
  /**
   * The MCP servers this session should be started with: the global list merged with the repo's
   * `.mcp.json` under the user's per-repo switches, `${VAR}` references resolved and stdio
   * commands normalized for the platform. Empty for a harness that cannot take them.
   */
  mcpServers(): Promise<ResolvedServer[]>;
  /**
   * Ids this app defines itself, whether or not this session gets them. A harness that reads its
   * own MCP config must keep them off there when `mcpServers()` does not carry them, so only this
   * app's copy can start.
   */
  ownedMcpIds(): string[];
  emit(event: SessionEvent): void;
  requestApproval(draft: ApprovalDraft): Promise<ApprovalDecision>;
  updateRef(patch: Partial<HarnessRef>): void;
  updateMeta(
    patch: Partial<Pick<SessionMeta, 'activeModel' | 'activeEffort' | 'fastModeStatus' | 'title' | 'queued' | 'statusDetail' | 'harnessCommands' | 'harnessCommandList'>>
  ): void;
  /** Cached live Codex catalog models (best-effort) used to supplement Pi's `openai-codex` provider. */
  cachedCodexModels?(): Promise<ModelInfo[]>;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  readJson<T>(name: string): Promise<T | null>;
  writeJson(name: string, data: unknown): Promise<void>;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  /** True while a turn is in progress. */
  readonly busy: boolean;
  /** Optional writer tracking beyond turns/tools. A resolved dispose alone must not clear it.
   * `undefined` means the runtime does not track its writers; it is treated like an adapter without
   * this method. */
  workspaceWriterState?(): 'active' | 'unknown' | 'quiescent' | undefined;
  /** Fresh subscription windows already observed on this runtime; reading never starts or queries it. */
  observedSubscriptionWindows?(): ObservedSubscriptionWindow[];
  start(): Promise<void>;
  /** Submit user input. Resolves once accepted by the harness (not when the turn finishes). */
  send(input: UserInput): Promise<void>;
  interrupt(): Promise<void>;
  setModel(model: ModelRef): Promise<void>;
  setEffort(effort: EffortLevel): Promise<void>;
  /** Changes the next request's premium speed preference; callers must wait for an idle runtime. */
  setFastMode?(enabled: boolean): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** False means the adapter accepted the request but had too little context to reduce. */
  compact?(options?: {
    /** The app asked for it by itself: report no turn and no running or idle for it, because whoever waits for this session's turns would take it for one. */
    quiet?: boolean;
  }): Promise<boolean | void>;
  /**
   * Engines that also compact inside a turn: the app hands over the size at which they should, so
   * that one long turn stays within it too. Between turns the app still checks for itself.
   * `undefined` restores the engine's own default, so a threshold the user clears leaves no trace.
   */
  setAutoCompactionWindow?(tokens: number | undefined): Promise<void>;
  /** Restores context to immediately before a persisted user message. Only supported by adapters with durable checkpoints. */
  rewindToUserMessage?(itemId: string): Promise<boolean>;
  listModels?(): Promise<ModelInfo[]>;
  /** The subagent types this engine can delegate to, when it can name them at all. */
  listAgents?(): Promise<AgentTypeInfo[]>;
  /**
   * Stops or steers one running subagent without sending the parent a message, interrupting it or
   * starting a turn. Resolves only once the engine confirms the child took it; rejects otherwise.
   */
  controlSubagent?(runId: string, kind: 'stop' | 'steer', message?: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface HarnessFactory {
  id: HarnessId;
  create(ctx: HarnessContext): HarnessAdapter;
}

// Best-effort detection of obviously destructive shell commands; not exhaustive.
// Verbatim copy kept in resources/pi/subagent-gate.ts; tests/resource-mirrors.test.ts compares the two.
export const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
  // rm: recursive + force flags in any arrangement, including shell-quoted flags
  /\brm\s+(?=(?:(?:"[^"]*"|'[^']*'|-\S+)\s+)*(?:"-[a-z]*r[a-z]*"|'-[a-z]*r[a-z]*'|"--recursive"|'--recursive'|-[a-z]*r[a-z]*\b|--recursive\b))(?=(?:(?:"[^"]*"|'[^']*'|-\S+)\s+)*(?:"-[a-z]*f[a-z]*"|'-[a-z]*f[a-z]*'|"--force"|'--force'|-[a-z]*f[a-z]*\b|--force\b))/i,
  /\brm\s+(?:(?:-\S+|"-{1,2}[a-zA-Z-]+"|'-{1,2}[a-zA-Z-]+')\s+)*(?:"-[a-z]*r[a-z]*"|'-[a-z]*r[a-z]*'|"--recursive"|'--recursive'|-[a-z]*r[a-z]*\b)(?:\s+-\S+|\s+"-{1,2}[a-zA-Z-]+"|\s+'-{1,2}[a-zA-Z-]+')*\s+["']?[/~]/i,
  // dd reading from or writing to a device node
  /\bmkfs\b|\bdd\s+(?:\S+\s+)*(?:if|of)=\/dev\//i,
  // chmod 777 with a recursive flag, in any order
  /\bchmod\s+(?=(?:\S+\s+)*(?:-[a-z]*r[a-z]*\b|--recursive\b))(?=(?:\S+\s+)*777)/i,
  // git force-push: --force, --force-with-lease, -f or a +-prefixed refspec, allowing global git options before push
  /\bgit(?:\s+-{1,2}\S+(?:\s+"[^"]*"|\s+\S+)?)*\s+push\b(?=\s)[^|;&]*?(?:--force(?:-with-lease)?\b|\s-f\b|\s\+\S)/i,
  /\bgit\s+reset\s+--hard\b/i,
  // any -f-containing flag cluster in any position
  /\bgit\s+clean\s+(?:-\S+\s+)*-[a-z]*f/i,
  /\bgit\s+checkout\s+--\s+\./i,
  /\b(shutdown|reboot|halt)\b/i,
  /\bformat(?:\.com)?\s+[a-z]:/i,
  // Windows del/rd/rmdir with recursive-quiet flags in any order
  /\bdel\s+(?:\/[a-z]+\s+)*\/[sq]/i,
  /\b(?:rd|rmdir)\s+(?:\/[a-z]+\s+)*\/s/i,
  // Remove-Item and its aliases with a recurse flag
  /\b(?:remove-item|ri)\s+(?:\S+\s+)*(?:-recurse\b|-[a-z]*r\b)/i,
  /\bnpm\s+publish\b|\bpnpm\s+publish\b|\byarn\s+publish\b/i,
  // Downloaded or decoded payloads piped directly into a shell
  /\b(?:curl|wget|base64)\b[^|;&\r\n]*\|\s*(?:ba)?sh\b/i,
  // PowerShell's download-and-evaluate aliases, including its pipeline form
  /\b(?:iex|invoke-expression)\s*(?:\(\s*)?(?:iwr|invoke-webrequest|irm|invoke-restmethod)\b/i,
  /\b(?:iwr|invoke-webrequest|irm|invoke-restmethod|curl|wget)\b[^|;&\r\n]*\|\s*(?:iex|invoke-expression)\b/i,
  /\b(?:sudo|doas|pkexec)\b/i,
  /(?:^|[|;&]\s*)\bsu(?:\s+(?!--?(?:help|version|h)\b)\S+|\s*$)/i,
  // arbitrary encoded payloads
  /\b(?:powershell|pwsh)(?:\.exe)?\s+(?:\S+\s+)*(?:-encodedcommand\b|-enc\b|-e\b)/i,
  /:\(\)\s*\{\s*:\|:&\s*\};:/
];

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMAND_PATTERNS.some((re) => re.test(command));
}
