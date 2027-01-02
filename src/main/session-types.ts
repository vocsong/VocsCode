/** Shared types and pure helpers used across SessionManager and its collaborators. */
import path from 'node:path';
import type {
  ApprovalDecision,
  AutoCompactionThreshold,
  GoalState,
  HarnessId,
  HarnessRef,
  ModelInfo,
  ModelRef,
  OngoingItem,
  OngoingSource,
  SessionEventEnvelope,
  SessionMeta,
  TranscriptItem
} from '../shared/types';
import { modelName } from '../shared/model-names';
import type { NotificationSoundEvent } from '../shared/notification-sounds';
import type { SharedSkillReceipt } from '../shared/shared-skills';
import type { LimitedTurn } from '../shared/usage-limit';
import type { BotRestorePoint } from '../shared/bots';
import type { AnalyticsStore } from './analytics';
import type { DiagnosticsLogger } from './diagnostics';
import type { HarnessAdapter, ReviewContext } from './harness/types';
import type { WorktreeLeaseManager } from './worktree-leases';
import type { ResolvedServer } from './mcp/effective';
import type { RuntimeResolver } from './runtime';
import type { SettingsStore } from './settings';
import type { SessionStore } from './store';
import { shortId, type Deferred } from './util/async';

/** Handoff text written into a cross-harness fork's session dir, consumed by its first message. */
export const FORK_CONTEXT_FILE = 'fork-context.md';
/** Alternate handoff slot so an in-place switch can stage without replacing a pending handoff. */
export const ALTERNATE_FORK_CONTEXT_FILE = 'fork-context-alternate.md';

export interface SessionManagerDeps {
  store: SessionStore;
  settings: SettingsStore;
  runtime: RuntimeResolver;
  analytics: AnalyticsStore;
  getSecret: (providerId: string) => Promise<string | undefined>;
  pushEvent: (env: SessionEventEnvelope) => void;
  pushSessions: (sessions: SessionMeta[]) => void;
  notify: (sessionId: string, title: string, body: string, soundEvent?: NotificationSoundEvent) => void;
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Whether this session is on screen in the focused desktop window (DesktopFocusTracker). A turn
   *  that ends while it is not is marked "done · not viewed"; absent counts as nobody looking. */
  isViewing?: (sessionId: string) => boolean;
  /** Fresh Builder scan of this Lead's checkout; undefined leaves the last sample in place. */
  scanTurnBuilders?: (lead: Pick<SessionMeta, 'id' | 'cwd'>, signal: AbortSignal) => Promise<OngoingItem[] | undefined>;
  /** The shared GitNexus MCP endpoint, started lazily. */
  sharedGitnexus?: () => Promise<string | null>;
  /** Path to the scope proxy the harness spawns in place of the GitNexus binary. */
  gitnexusProxyPath?: string;
  /** Path to resources/mcp/vocs-memory.mjs, the Layer 2 wiki server. */
  memoryServerPath?: string;
  mergeServerPath?: string;
  /** userData path, so the memory server can recall session history (search.db). */
  memoryUserData?: string;
  /** Mints a session's intelligence-gateway endpoint and token; null when the gateway is off. */
  memoryGateway?: (sessionId: string) => { url: string; token: string } | null;
  /** Connected Vocs MCP Hub connections, as loopback proxy servers (`vocs-hub.ts`); absent: none. */
  hubServers?: () => Promise<ResolvedServer[]>;
  /** A stopping runtime loses its memory capability before disposal settles. */
  revokeMemoryGateway?: (sessionId: string) => void;
  /** A runtime entering Plan must stop any in-flight writes through its memory gateway. */
  restrictMemoryGateway?: (sessionId: string) => void;
  /** Layer 2 digest for priming a new session's system prompt; absent disables priming. */
  knowledgeDigest?: (scope: { projectRoot: string; cwd: string; branch?: string }) => Promise<string | null>;
  /**
   * The app's own instruction layer for one harness (see `shared/app-instructions.ts`). Read live:
   * the three harnesses with a system prompt take it at start, the rest through the first message.
   */
  appInstructions?: (harness: HarnessId) => Promise<string | undefined>;
  /** Cached live Codex catalog models (best-effort) used to supplement Pi's `openai-codex` provider. */
  cachedCodexModels?: () => Promise<ModelInfo[]>;
  /** Main-process routine lifecycle; absent in hosts without a scheduler. */
  routines?: {
    onSessionIdle(sessionId: string): Promise<void>;
    removeForSession(sessionId: string): Promise<void>;
    pauseForRetirement(sessionId: string): Promise<void>;
  };
  /** The bots feature; absent in hosts without it. */
  bots?: SessionBots;
  /** Structured NDJSON diagnostics sink; absent in isolated unit tests that omit it. */
  diagnostics?: DiagnosticsLogger;
  /** Canonical `cwd` writer lease coordinator; created internally when omitted. */
  leases?: WorktreeLeaseManager;
  /** Persists 30-day Git restore points created when a dirty session worktree is force-dropped. */
  recordRestorePoint?: (point: BotRestorePoint) => Promise<void>;
  /** Test seam: how long an ordinary Stop waits for its adapter's disposal before releasing the session. */
  disposeWaitMs?: number;
}

export type SessionSendSource = 'user' | 'goal' | 'routine' | 'bot';

export type SharedSkillResolver = (name: string) => Promise<{ receipt: SharedSkillReceipt; content: string }>;

/** What the bots feature adds to its own sessions. */
export interface SessionBots {
  /** Role, memory and working rules, read at each runtime start. */
  instructions(meta: SessionMeta): string | undefined;
  /** What bounds a review that is under way. Without it, a review session does not start. */
  review?(meta: SessionMeta): ReviewContext | undefined;
  /** How large this session may grow before its context is compacted. `app`: whatever Settings says. */
  contextLimit?(meta: SessionMeta): AutoCompactionThreshold | 'app';
  /** Its account waits for a usage limit to reset. */
  outOfUsage?(meta: SessionMeta): boolean;
  /** Changes when the owner edits what those say, or whether the app reviews a job, so the conversation's next turn starts a runtime that knows. */
  revision(meta: SessionMeta): string;
  /** The conversation's own tools, bound to the runtime that is starting. For the builder of a job the app reviews: the one that hands over its commit. */
  tools(sessionId: string, current: () => boolean): Promise<ResolvedServer[]>;
  /** That runtime is going away: its tools stop answering. */
  release(sessionId: string): void;
  /** The user sends this now, or an earlier message anew. It is unread until it is delivered, or turns out not to be. */
  typed(meta: SessionMeta, message: { item: string; text: string }): void;
  /** The user's message is about to go out. Returns where its jobs stand, or what a job has to know first, to put in front of what they typed. */
  userTurn(meta: SessionMeta, turn: { item: string; withState: boolean }): string | undefined;
  /** That message starts a turn now. */
  delivered(meta: SessionMeta, item: string): void;
  /** That message could not be sent, so nobody saw it or what was put in front of it. */
  undelivered(meta: SessionMeta, item: string): void;
  /** Someone stops what this session is doing. */
  halted(meta: SessionMeta): void;
  /** Its bot's name, which a job's session is announced under. */
  nameOf(meta: SessionMeta): string | undefined;
  /** True keeps a finished turn from being marked unread or announced. */
  quietTurn(meta: SessionMeta, turn: LimitedTurn): boolean;
}

export interface ControlledTurnResult {
  outcome: 'succeeded' | 'failed' | 'interrupted' | 'unknown';
  inputId: string;
  runtimeId: string;
  turnId?: string;
  outputIds: string[];
}

export interface ControlledTurn {
  operationId: string;
  inputId: string;
  runtimeId: string;
  runtime?: ActiveSession;
  dispatched: boolean;
  started: boolean;
  canceled: boolean;
  uncertain: boolean;
  terminal?: ControlledTurnResult['outcome'];
  turnId?: string;
  outputIds: Set<string>;
  ended: Deferred<void>;
  writes: Set<Promise<void>>;
  writeFailed: boolean;
  /** Synchronous grant check, run again immediately before the runtime's adapter starts. */
  startAllowed: () => void;
}

export interface SessionActivity {
  /** An owned runtime still exists, including during disposal or an uncertain stop. */
  active: boolean;
  starting: boolean;
  turn: boolean;
  tools: number;
  /** Native children outlive the root turn and its delegation tool result. */
  nativeChildren?: number;
  /** An ordinary runtime still owns possible process writers/autonomous follow-ups. */
  processes?: boolean;
  approvals: number;
  compacting: boolean;
  queued: number;
  tearingDown: boolean;
  uncertain: boolean;
  quiescent: boolean;
}

export interface StreamCheckpoint {
  at: number;
  size: number;
}

export interface ActiveSession {
  adapter: HarnessAdapter;
  /** The version of its bot that a conversation's runtime was told about. */
  botRevision?: string;
  /** Input acceptance is not a terminal turn observation (including ordinary source writers). */
  turnPending?: symbol;
  /** Only a settled assistant message can end a fallback turn with a merge handoff. */
  mergeHandoffText?: string;
  /** Claude's SDK queue does not report its length through session metadata. */
  routineQueuedBehindClaudeTurn?: symbol;
  turnBuilderScan?: AbortController;
  /** While this turn is live, do not send possibly echoed skill content to diagnostics or titling. */
  sharedSkillTurn?: boolean;
  startupDispatched: boolean;
  tearingDown: boolean;
  uncertain: boolean;
  disposalFailed?: boolean;
  disposal: Promise<void> | null;
  nativeChildren: Map<string, { startedAt: number; running: boolean; agent?: string; description?: string; mode?: 'foreground' | 'background'; turns?: number; toolUses?: number }>;
  /** Live ongoing items pushed per producer channel (`tasks`, `hooks`, `wakeup`, `threads`). */
  ongoingBySource: Map<OngoingSource, OngoingItem[]>;
  /** Parent turn finished while autonomous background work was still active; notify once it settles. */
  deferredTurnNotice: { ts: number; status: 'completed' | 'failed'; error?: string } | null;
  /** App-driven goal continuation deferred while autonomous background work is still active. */
  deferredGoalContinuation: { goal: GoalState } | null;
  /** Short grace timer after ongoing work clears so an immediate parent wakeup turn goes first. */
  ongoingSettleTimer: NodeJS.Timeout | null;
  approvals: Map<string, Deferred<ApprovalDecision>>;
  liveItems: Map<string, TranscriptItem>;
  /** Monotonic per-item mutation revision so settled items are persisted once per revision. */
  itemRevisions?: Map<string, number>;
  /** Highest revision durably written to transcript.jsonl for each live item. */
  persistedRevisions?: Map<string, number>;
  /** In-flight append promises keyed by item ID, so flushLive awaits instead of double-writing. */
  inFlightWrites?: Map<string, { rev: number; promise: Promise<void> }>;
  /** First published upsert for each live item, in ascending sequence order. */
  firstUpsertSeq?: Map<string, number>;
  /** Size of the durable history that predates the live upsert sequence. */
  transcriptPrefixBytes?: Promise<number>;
  /** Model active when each running tool call began, retained until its terminal upsert. */
  toolModels: Map<string, ModelRef>;
  dirty: Set<string>;
  lastAssistantText: string;
  starting: Promise<void> | null;
  /** Last list the harness reported, before app metadata and user overrides, so it can be re-published. */
  models: ModelInfo[] | null;
  /** Prevent repeated automatic requests until reported context falls below the threshold. */
  autoCompactionThreshold: AutoCompactionThreshold | undefined;
  autoCompactionLatched: boolean;
  autoCompactionRetryAt: number;
  autoCompactionRetryTimer: NodeJS.Timeout | null;
  compactionInFlight: Promise<boolean | void> | null;
  /** The harness says that it is compacting, asked to or by itself inside a turn. */
  harnessCompacting?: boolean;
  /** Window last handed to an engine that compacts itself; undefined means it still has its own. */
  autoCompactionWindow: number | undefined;
  /** Pending or waiting goal auto-continuation, so a newer turn can replace it instead of racing it. */
  goalContinuationTimer: NodeJS.Timeout | null;
  /** A goal set during another turn must first reach the harness, even when auto-continue is off. */
  pendingGoalKickoff: { goal: GoalState; resume: boolean } | null;
  /** Last on-disk copy of each still-streaming assistant item: when it was written and how big it was. */
  checkpoints: Map<string, StreamCheckpoint>;
  /** Wakes the checkpointer when an item has grown enough but was written too recently. */
  checkpointTimer: NodeJS.Timeout | null;
}

/**
 * Whether the session is still waiting to be named. Sessions written before `titleIsPlaceholder`
 * existed carry no flag, so the old marker — the untouched default title — still counts.
 */
export function isPlaceholderTitle(meta: SessionMeta): boolean {
  return meta.titleIsAutomatic !== false && (meta.titleIsPlaceholder === true || (meta.titleIsAutomatic === undefined && meta.title === 'New session'));
}

/** Model-independent estimate: Unicode code points / 4, not a provider tokenizer or bill. */
export function measureUserInput(sessionId: string, text: string): NonNullable<Extract<TranscriptItem, { kind: 'user' }>['userInput']> {
  let characters = 0;
  for (const _ of text) characters++;
  return { id: shortId('input_'), sessionId, ts: Date.now(), tokens: Math.ceil(characters / 4) };
}

/** `provider/model` for log lines, or 'default' when the harness picks. */
export function describeModel(model: ModelRef | undefined): string {
  return model ? modelName(model.provider, model.model) : 'default';
}

/** Which provider-side session a harness will try to resume, or '' for a fresh start. */
export function describeResume(ref: HarnessRef): string {
  if (ref.claudeSessionId) return `claude:${ref.claudeSessionId}${ref.forkOnResume ? ' (fork)' : ''}`;
  if (ref.codexThreadId) return `codex:${ref.codexThreadId}`;
  if (ref.piSessionFile) return `pi:${path.basename(ref.piSessionFile)}`;
  if (ref.acpSessionId) return `acp:${ref.acpSessionId}`;
  if (ref.cursorAgentId) return `cursor:${ref.cursorAgentId}`;
  if (ref.nativeHistory) return 'native:history';
  return '';
}
