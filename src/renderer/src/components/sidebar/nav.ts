/**
 * Pure sidebar grouping, ordering, and keyboard-navigation helpers.
 * Keeps rendered folder groups and Ctrl+Arrow / Ctrl+Shift+Arrow navigation on one shared model.
 */
import { isOpenJob, jobStatus, type Bot, type BotJob, type BotJobStatus } from '../../../../shared/bots';
import type { AppSettings, SessionMeta } from '../../../../shared/types';
import { basename } from '../../format';
import { ENDED_JOBS_SHOWN, sessionsOf } from '../../store/bots';
import { inSidebarView, sidebarViewOf, sortSessionRows } from '../../sessionOrder';

export { inSidebarView, sidebarViewOf, sortSessionRows };

/** One folder in sidebar display order, with its non-archived session ids in row order. In the Bots view, a bot. */
export interface SidebarNavFolder {
  root: string;
  sessionIds: string[];
}

export interface SidebarFolderGroup {
  root: string;
  list: SessionMeta[];
}

/**
 * Group sessions by `projectRoot`, optionally include empty remembered folders, and sort folders
 * by saved `folderOrder` (with unpositioned folders alphabetically after positioned ones).
 */
export function groupSidebarFolders(
  visible: SessionMeta[],
  opts: { folders?: readonly string[]; folderOrder?: readonly string[]; includeEmptyFolders: boolean }
): SidebarFolderGroup[] {
  const byProject = new Map<string, SessionMeta[]>();
  for (const s of visible) {
    const key = s.config.projectRoot;
    const bucket = byProject.get(key);
    if (bucket) bucket.push(s);
    else byProject.set(key, [s]);
  }
  const groups: SidebarFolderGroup[] = [...byProject.entries()].map(([root, list]) => ({
    root,
    list: sortSessionRows(list)
  }));
  if (opts.includeEmptyFolders) {
    // A folder whose last active session was archived or deleted stays listed so a new
    // session can still be added to it.
    for (const root of opts.folders ?? []) {
      if (!byProject.has(root)) groups.push({ root, list: [] });
    }
  }
  // Positioning is persistent: folders follow the manually saved order and stay put no
  // matter which session was active last. Folders never positioned sort alphabetically
  // after the positioned ones.
  const order = opts.folderOrder ?? [];
  const pos = (root: string) => {
    const i = order.indexOf(root);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  groups.sort((a, b) => pos(a.root) - pos(b.root) || basename(a.root).localeCompare(basename(b.root)));
  return groups;
}

export interface SidebarJob {
  job: BotJob;
  status: BotJobStatus;
  sessions: SessionMeta[];
}

/** The bots store, as far as the list needs it. */
export interface SidebarBots {
  bots: readonly Bot[];
  jobs: readonly BotJob[];
  /** Bots whose ended jobs are shown. */
  showEnded: readonly string[];
}

export interface SidebarBotGroup {
  bot: Bot;
  /** What needs the user first, then newest first. */
  open: SidebarJob[];
  /** Newest first, no more than the panel lists. */
  ended: BotJob[];
  /** Its jobs show, and among them its ended ones. */
  expanded: boolean;
  endedShown: boolean;
}

/**
 * Bots by when the user last wrote to them, each with its jobs. `held` is an order of job ids to
 * keep, so rows stay where they are while the pointer moves over them; jobs that come later follow in
 * the order they came.
 */
export function groupSidebarBots(
  { bots, jobs, showEnded }: SidebarBots,
  all: SessionMeta[],
  opts: { archived: boolean; expanded?: Record<string, boolean>; held?: readonly string[] | null }
): SidebarBotGroup[] {
  const sessions = all.filter((session) => session.bot);
  const order = sortSessionRows(sessions.filter((session) => session.bot?.role === 'chat')).map((session) => session.id);
  const place = (list: readonly string[], id: string | null) => { const at = id ? list.indexOf(id) : -1; return at < 0 ? list.length : at; };
  return bots.filter((bot) => !!bot.archived === opts.archived)
    .sort((a, b) => place(order, a.chatSessionId) - place(order, b.chatSessionId) || b.createdAt - a.createdAt)
    .map((bot) => {
      const own = jobs.filter((job) => job.botId === bot.id).sort((a, b) => b.createdAt - a.createdAt);
      const open = own.filter(isOpenJob)
        .map((job) => { const work = sessionsOf(job, sessions); return { job, status: jobStatus(job, work), sessions: work }; })
        .sort((a, b) => opts.held
          ? place(opts.held, a.job.id) - place(opts.held, b.job.id) || a.job.createdAt - b.job.createdAt
          : Number(b.status === 'needs-you') - Number(a.status === 'needs-you'));
      const expanded = opts.expanded?.[bot.id] ?? open.length > 0;
      return { bot, open, ended: own.filter((job) => !isOpenJob(job)).slice(0, ENDED_JOBS_SHOWN), expanded, endedShown: expanded && showEnded.includes(bot.id) };
    });
}

/**
 * The Recent view as nav entries: one flat recency order (sortSessionRows over every folder),
 * cut into runs of consecutive rows from the same folder, so Ctrl+Shift+Arrow jumps to the next
 * row that belongs to a different folder.
 */
function recentNavModel(visible: SessionMeta[]): SidebarNavFolder[] {
  const runs: SidebarNavFolder[] = [];
  for (const s of sortSessionRows(visible)) {
    const last = runs[runs.length - 1];
    if (last?.root === s.config.projectRoot) last.sessionIds.push(s.id);
    else runs.push({ root: s.config.projectRoot, sessionIds: [s.id] });
  }
  return runs;
}

/**
 * Sidebar display order mirrored as a pure model so keyboard navigation (Ctrl+Arrow) matches what
 * the sidebar renders: folders by saved order with sessions by sortSessionRows, or — in the Recent
 * view — one recency order across folders. In the Bots view each bot is a folder: its conversation,
 * then the sessions of the jobs shown under it. Always reflects non-archived sessions, except for ended
 * jobs while they show, and no search filter.
 */
export function sidebarNavModel(all: SessionMeta[], settings: AppSettings | null, bots: SidebarBots): SidebarNavFolder[] {
  const view = sidebarViewOf(settings);
  if (view === 'bots') {
    const sessions = all.filter((s) => s.bot);
    return groupSidebarBots(bots, sessions, { archived: false, expanded: settings?.expandedBots }).map(({ bot, open, ended, expanded, endedShown }) => ({
      root: bot.id,
      sessionIds: [
        ...sessions.filter((s) => s.id === bot.chatSessionId).map((s) => s.id),
        ...(expanded ? open.flatMap((entry) => entry.sessions[0]?.id ?? []) : []),
        ...(endedShown ? ended.flatMap((job) => sessionsOf(job, sessions)[0]?.id ?? []) : [])
      ]
    }));
  }
  const visible = all.filter((s) => !s.archived && inSidebarView(s, view));
  if (view === 'recent') return recentNavModel(visible);
  return groupSidebarFolders(visible, {
    folders: settings?.folders,
    folderOrder: settings?.folderOrder,
    includeEmptyFolders: true
  }).map((g) => ({ root: g.root, sessionIds: g.list.map((s) => s.id) }));
}

/** Where Ctrl+Arrow starts from: a bot's session without a row of its own stands on its job's row, or else on its bot's. */
export function sidebarNavStart(model: SidebarNavFolder[], sessions: readonly SessionMeta[], jobs: readonly BotJob[], activeId: string | null): string | null {
  const tag = sessions.find((s) => s.id === activeId)?.bot;
  const group = tag && model.find((f) => f.root === tag.botId);
  if (!group || !activeId || group.sessionIds.includes(activeId)) return activeId;
  const siblings = (tag.role === 'job' && jobs.find((job) => job.id === tag.jobId)?.sessionIds) || [];
  return group.sessionIds.find((id) => siblings.includes(id)) ?? group.sessionIds[0] ?? activeId;
}

/** Flat session rows in visual order across all folders. */
function flatRows(model: SidebarNavFolder[]): { sessionId: string; root: string }[] {
  return model.flatMap((f) => f.sessionIds.map((sessionId) => ({ sessionId, root: f.root })));
}

/** Ctrl+Arrow: the session visually above/below the active one, wrapping at the ends. */
export function nextSessionTarget(model: SidebarNavFolder[], activeId: string | null, down: boolean): { sessionId: string; root: string } | null {
  const rows = flatRows(model);
  if (rows.length === 0) return null;
  const at = rows.findIndex((r) => r.sessionId === activeId);
  if (at === -1) return down ? rows[0] : rows[rows.length - 1];
  return rows[(at + (down ? 1 : -1) + rows.length) % rows.length];
}

/**
 * Ctrl+Shift+Arrow: the first session of the folder below/above the active one, wrapping at the
 * ends. Folders with no sessions are skipped (there is nothing to select in them).
 */
export function nextFolderTarget(model: SidebarNavFolder[], activeId: string | null, down: boolean): { sessionId: string; root: string } | null {
  const withSessions = model.filter((f) => f.sessionIds.length > 0);
  if (withSessions.length === 0) return null;
  const at = withSessions.findIndex((f) => f.sessionIds.includes(activeId ?? ''));
  if (at === -1) return { sessionId: withSessions[0].sessionIds[0], root: withSessions[0].root };
  const folder = withSessions[(at + (down ? 1 : -1) + withSessions.length) % withSessions.length];
  return { sessionId: folder.sessionIds[0], root: folder.root };
}
