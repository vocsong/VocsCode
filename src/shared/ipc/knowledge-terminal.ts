import type { KnowledgeGraph, KnowledgePageDetail, KnowledgeSearchResult, KnowledgeView } from '../knowledge';
import type { CollectionMember, ContextPacket, IntelligenceSearchResponse, IntelligenceView, MemoryExportBundle, MemoryState, MemoryType } from '../intelligence';
import type { KnowledgeUsageDays, KnowledgeUsageReport, KnowledgeUsageVote } from '../knowledge-usage';
import type { ShellKind, ShellOption, TerminalInfo } from '../terminal';

/** Project knowledge, memory and terminals. Part of `IpcContract` in ../ipc.ts. */
export interface KnowledgeTerminalContract {
  /** Layer 2 project knowledge for one session's project: pages, proposals and review state. */
  'knowledge:view': [{ sessionId: string }, KnowledgeView];
  /** One page with its provenance, related pages and staleness. */
  'knowledge:read': [{ sessionId: string; id: string }, KnowledgePageDetail | null];
  /** Scored search over the project's pages (accepted pages only unless asked otherwise). */
  'knowledge:search': [{ sessionId: string; q: string; limit?: number; includeHistorical?: boolean }, KnowledgeSearchResult[]];
  /** Start an empty wiki for the project, for a project whose docs are too thin to bootstrap from. */
  'knowledge:create': [{ sessionId: string }, KnowledgeView];
  /** Accept or reject one proposal; rejecting remembers the claim. */
  'knowledge:review': [{ sessionId: string; id: string; action: 'accept' | 'reject'; note?: string }, KnowledgeView];
  /** Accept every proposal and draft at once; deprecated and superseded pages are left alone. */
  /** Run the docs scan (bootstrap), an episode distillation, or a PR reflection with the utility model. */
  'knowledge:generate': [{ sessionId: string; mode: 'bootstrap' | 'distill' | 'reflect' }, { ok: boolean; detail?: string; error?: string }];
  /** Copy reviewed pages into the tracked docs/wiki/ path; committing them stays the user's act. */
  'knowledge:publish': [{ sessionId: string; ids: string[] }, { ok: boolean; dir: string; written: string[]; error?: string }];
  /** The derived relation graph (labels, anchors, links) for a session's project. */
  'knowledge:graph': [{ sessionId: string }, KnowledgeGraph];
  /** Deletes one page without tombstoning it; rejecting is what stops a claim returning. */
  'knowledge:delete': [{ sessionId: string; id: string }, KnowledgeView];

  /** Memory records, collections, the graph provider and the gateway for one session's project. */
  'intelligence:view': [{ sessionId: string }, IntelligenceView];
  /** Federated, permission-scoped evidence search: the planner the agents' tools use, for the panel. */
  'intelligence:search': [{ sessionId: string; query: string; scope?: 'project' | 'collection'; limit?: number; includeHistorical?: boolean }, IntelligenceSearchResponse & { usageReceipt?: string }];
  /** A bounded, cited context packet for one question. */
  'intelligence:compile': [{ sessionId: string; query: string; budgetTokens?: number; scope?: 'project' | 'collection' }, ContextPacket & { usageReceipt?: string }];
  /** Local-only counters and opt-in for the held session's project. */
  'intelligence:usage:view': [{ sessionId: string; days: KnowledgeUsageDays }, KnowledgeUsageReport];
  'intelligence:usage:configure': [{ sessionId: string; days: KnowledgeUsageDays; enabled: boolean }, KnowledgeUsageReport];
  'intelligence:usage:clear': [{ sessionId: string; days: KnowledgeUsageDays }, KnowledgeUsageReport];
  'intelligence:usage:vote': [{ sessionId: string; receipt: string; vote: KnowledgeUsageVote }, boolean];
  /** Adds a record by hand: a lesson for the project, or a preference the user declares. */
  'intelligence:memory:add': [{ sessionId: string; type: MemoryType; title: string; text: string; scope: 'project' | 'personal' }, IntelligenceView];
  /** A person's decision about one record: verify, activate, mark uncertain, reject, expire or revoke. */
  'intelligence:memory:decide': [{ sessionId: string; id: string; to: MemoryState; note?: string }, IntelligenceView];
  /** Deletes a record, its index entry and anything promoted from it; the text is tombstoned. */
  'intelligence:memory:forget': [{ sessionId: string; id: string }, IntelligenceView];
  /** Writes a record into the project wiki as a human-reviewed page. */
  'intelligence:memory:apply': [{ sessionId: string; id: string }, { pageId: string; view: IntelligenceView }];
  /** This project's own records as a portable bundle; collection and personal memory stay behind. */
  'intelligence:memory:export': [{ sessionId: string }, MemoryExportBundle];
  'intelligence:memory:import': [{ sessionId: string; bundle: unknown }, { imported: number; skipped: number; view: IntelligenceView }];
  /** Session-end reflection, on request: one captured episode plus candidate lessons. */
  'intelligence:reflect': [{ sessionId: string }, { ok: boolean; captured: number; candidates: number; detail?: string; error?: string }];
  /** Promotes a wiki page or a record into a collection or personal memory; the caller is the reviewer. */
  'intelligence:promote': [{ sessionId: string; pageId?: string; recordId?: string; to: 'collection' | 'personal'; collectionId?: string }, IntelligenceView];
  /** Approves or rejects a promotion an agent asked for. */
  'intelligence:promotion:decide': [{ sessionId: string; id: string; decision: 'approve' | 'reject' }, IntelligenceView];
  /** Creates a collection, or replaces an existing one's name, description and membership. */
  'intelligence:collection:save': [{ sessionId: string; id?: string; name: string; description?: string; members: CollectionMember[] }, IntelligenceView];
  /** Deletes a collection and revokes everything promoted into it. */
  'intelligence:collection:delete': [{ sessionId: string; id: string }, IntelligenceView];
  /** Builds the optional graph index for a project that opted in; never runs on its own. */
  'intelligence:graph:index': [{ sessionId: string }, IntelligenceView];
  /** Clears the derived graph cache; authoritative records are untouched. */
  'intelligence:graph:clear': [{ sessionId: string }, IntelligenceView];

  'terminal:list': [void, TerminalInfo[]];
  /** Read-only plain-text screen of one terminal: never attaches, pauses or resizes it. */
  'terminal:screen': [{ terminalId: string; lines?: number }, { info: TerminalInfo; lines: string[]; seq: number }];
  'terminal:shells': [void, ShellOption[]];
  'terminal:create': [{ sessionId: string; shell?: ShellKind; cols?: number; rows?: number }, TerminalInfo];
  /** Start showing a terminal: the screen as it is now plus the seq of the last chunk it contains. */
  'terminal:attach': [{ terminalId: string; cols: number; rows: number }, { snapshot: string; seq: number; info: TerminalInfo }];
  'terminal:input': [{ terminalId: string; data: string }, void];
  'terminal:resize': [{ terminalId: string; cols: number; rows: number }, void];
  /** Renderer consumed `chars` of output; lets main resume a PTY it paused for flow control. */
  'terminal:ack': [{ terminalId: string; chars: number }, void];
  'terminal:kill': [{ terminalId: string }, void];
  'terminal:restart': [{ terminalId: string }, TerminalInfo];
  'terminal:close': [{ terminalId: string }, void];
  'terminal:clear': [{ terminalId: string }, void];
  'terminal:rename': [{ terminalId: string; title: string }, TerminalInfo];
}
