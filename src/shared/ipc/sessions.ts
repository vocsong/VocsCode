import type { HousekeepInventory, HousekeepOutcome, HousekeepPreview } from '../housekeep';
import type {
  ApprovalResponse,
  CreateSessionRequest,
  EffortLevel,
  HarnessId,
  ImageAttachment,
  ModelRef,
  PermissionMode,
  SearchFilters,
  SearchResponse,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../types';
import type { AgentClientContext, AgentState } from '../agent';
import type { ChatImportPreview, ChatImportSource } from '../chat-import';
import type { AgentTypeInfo, SubagentRun, SubagentRunSummary } from '../subagents';
import type { AgentFileFields, ParsedAgentFile } from '../agent-files';
import type { ProjectAgentInfo } from '../agent-info';
import type { ClaudeAgentFileInfo } from '../claude-agent-files';
import type { WorktreeLeaseInfo } from '../worktree-leases';

/**
 * What the Claude subagent rows are built from: the types the engine names, the project's own
 * definitions, and the model this session's subagents fall back to.
 *
 * `types` is empty for a session that is not running — only a live engine can name its agent types —
 * while `files` is readable at any time. `forced` says whether the session's model is being applied
 * to every delegated agent, which is what a project pin turns off.
 */
export interface ClaudeAgentTypesInfo {
  types: AgentTypeInfo[];
  files: ClaudeAgentFileInfo[];
  /** The model a subagent runs on when nothing overrides it; null when the session has none yet. */
  sessionModel: string | null;
  forced: boolean;
}

/** Sessions, their subagents and approvals, housekeeping, and Vesta. Part of `IpcContract` in ../ipc.ts. */
export interface SessionsContract {
  'sessions:list': [void, SessionMeta[]];
  /** Active canonical `cwd` writer/read leases across sessions (globally or for one checkout). */
  'sessions:leases': [{ cwd?: string } | void, WorktreeLeaseInfo[]];
  /** Desktop-only explicit discovery; the renderer never supplies filesystem paths. */
  'sessions:importList': [{ source: ChatImportSource }, ChatImportPreview];
  'sessions:import': [{ source: ChatImportSource; ids: string[]; repairOnly?: boolean }, { imported: SessionMeta[]; skipped: number }];
  'sessions:create': [CreateSessionRequest, SessionMeta];
  'sessions:get': [{ id: string }, SessionMeta | null];
  'sessions:transcript': [{ id: string }, TranscriptItem[]];
  /** Tail-first window of a transcript: items [start, end), newest by default. `before` names the item
   *  the window ends at and wins over `end`. The desktop window gets whole items, and parts that start
   *  where a turn does; any other caller gets the trimmed copy, and nothing in the request changes that.
   *  `seq` is the event floor the window reflects; absent on desktops that predate sequencing. */
  'sessions:transcriptPage': [{ id: string; start?: number; end?: number; limit?: number; before?: string }, { items: TranscriptItem[]; start: number; total: number; seq?: number }];
  /** Every item before `before`, without its heavy content: what the Usage and Goal views need of the
   *  part of a conversation that isn't loaded. */
  'sessions:transcriptOutline': [{ id: string; before: string }, TranscriptItem[]];
  /** Lazily hydrates an externalized (>256 KiB) tool-output blob on demand. */
  'sessions:readToolOutputBlob': [{ sessionId: string; hash: string }, { content: string | null; bytes?: number }];
  /** Subagent runs recorded for a pi session, newest first. */
  'subagents:list': [{ id: string }, SubagentRunSummary[]];
  /** One run with its transcript items and per-call rows, or null when it is gone. */
  'subagents:get': [{ id: string; runId: string }, SubagentRun | null];
  /** Stops one running subagent without stopping the parent turn. */
  'subagents:stop': [{ id: string; runId: string }, { ok: boolean; error?: string }];
  /** Sends a mid-run instruction to one running subagent. */
  'subagents:steer': [{ id: string; runId: string; message: string }, { ok: boolean; error?: string }];
  /** The project's subagent definitions, the shipped templates, and their git state. */
  'agents:list': [{ id: string }, ProjectAgentInfo];
  /** One definition's file contents, for the editor. */
  'agents:get': [{ id: string; name: string }, ParsedAgentFile | null];
  /** Writes a definition, creating the project's ignore rule when it is the first one. */
  'agents:save': [{ id: string; fields: AgentFileFields; prompt: string }, { ok: boolean; path?: string; error?: string }];
  'agents:delete': [{ id: string; name: string }, { ok: boolean; error?: string }];
  /** Shares one definition with the repo, or keeps it local again. */
  'agents:track': [{ id: string; name: string; tracked: boolean }, { ok: boolean; error?: string }];
  /** The Claude agent types a session can delegate to, and the definitions its project supplies. */
  'claude-agents:list': [{ id: string }, ClaudeAgentTypesInfo];
  /** Pins (or with `null`, unpins) one project definition's model, rewriting only its `model:` line. */
  'claude-agents:setModel': [{ id: string; name: string; model: string | null }, { ok: boolean; error?: string }];
  /** Writes a definition; refuses a built-in name unless `override`, and a name an existing definition owns. */
  'claude-agents:create': [{ id: string; name: string; description: string; prompt: string; model?: string | null; override?: boolean }, { ok: boolean; path?: string; error?: string }];
  /** Deep search: session titles/goals plus full transcript content (FTS5 index in main). */
  'sessions:search': [{ q: string; filters?: SearchFilters; limit?: number }, SearchResponse];
  'sessions:delete': [{ id: string; removeWorktree?: boolean }, void];
  'sessions:rename': [{ id: string; title: string }, SessionMeta];
  'sessions:label': [{ id: string; label?: string }, SessionMeta];
  'sessions:archive': [{ id: string; archived: boolean; removeWorktree?: boolean; forceWorktree?: boolean }, SessionMeta];
  /** Local desktop only; review first, then apply a one-use preview. */
  'housekeep:preview': [{ protectedIds: string[]; recentDaysOverride?: number }, HousekeepPreview];
  'housekeep:assess': [{ previewId: string }, HousekeepPreview];
  'housekeep:apply': [{ previewId: string; ids: string[]; protectedIds: string[] }, HousekeepOutcome[]];
  /** Local desktop only, read-only, with no renderer-supplied scan paths. */
  'housekeep:inventory': [void, HousekeepInventory];
  'sessions:pin': [{ id: string; pinned: boolean }, SessionMeta];
  /** Persists a pinned-section drag reorder: ids in their new display order. */
  'sessions:pinOrder': [{ ids: string[] }, void];
  /** The desktop viewed this session: clears "done · not viewed". Local-only. */
  'sessions:markViewed': [{ id: string }, SessionMeta];
  'sessions:send': [{ id: string; input: UserInput }, void];
  /** Replaces a sent message, discards its later transcript items, and runs it again. */
  'sessions:editAndResend': [{ id: string; userItemId: string; input: UserInput }, TranscriptItem[]];
  'sessions:interrupt': [{ id: string }, void];
  'sessions:setModel': [{ id: string; model: ModelRef }, SessionMeta];
  'sessions:setEffort': [{ id: string; effort: EffortLevel }, SessionMeta];
  'sessions:setFastMode': [{ id: string; enabled: boolean }, SessionMeta];
  'sessions:setPermissionMode': [{ id: string; mode: PermissionMode }, SessionMeta];
  'sessions:compact': [{ id: string }, { ok: boolean; detail?: string }];
  'sessions:clearTranscript': [{ id: string }, void];
  'sessions:export': [{ id: string }, { path: string | null }];
  'sessions:fork': [{ id: string; harness?: HarnessId }, SessionMeta | null];
  /** Switches a session's harness in place, keeping its workspace, worktree, and transcript. */
  'sessions:switchHarness': [{ id: string; harness: HarnessId; model?: ModelRef; acpAgent?: string }, SessionMeta];
  /** Clears a pending cross-harness/fork handoff so the next message starts without prior chat text. */
  'sessions:discardHandoff': [{ id: string }, SessionMeta];
  'sessions:goal': [
    { id: string; action: 'set' | 'pause' | 'resume' | 'clear' | 'complete' | 'update'; objective?: string; autoContinue?: boolean; maxIterations?: number },
    SessionMeta
  ];

  /** Vesta, the in-app assistant. Its reach is the allowlist in shared/agent-manifest.ts, not this contract. */
  'agent:state': [void, AgentState];
  /** Sends a message (with pasted images, when any); the reply streams back over `push:agentState`. */
  'agent:send': [{ text: string; context?: AgentClientContext; images?: ImageAttachment[] }, void];
  'agent:cancel': [void, void];
  /** Applies or declines a pending proposal (a batch of gated capability calls). */
  'agent:resolve': [{ proposalId: string; approve: boolean }, void];
  'agent:reset': [void, void];

  'approvals:respond': [{ sessionId: string; requestId: string; decision: ApprovalResponse }, void];
}
