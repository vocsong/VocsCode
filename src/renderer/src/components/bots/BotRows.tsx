/** The sidebar's Bots list: a tree of bots, the most recently used first, with each bot's jobs under it. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type KeyboardEvent } from 'react';
import { jobDetail, mergesItself, type Bot } from '@shared/bots';
import type { SessionMeta } from '@shared/types';
import { invoke } from '../../api';
import { relTime } from '../../format';
import { toastError, useStore } from '../../store';
import { editBot, ENDED_JOBS_SHOWN, openBot, showBotJobs, summarize, useBots, withStatus, type OpenJob } from '../../store/bots';
import { showContextMenu } from '../ContextMenu';
import { groupSidebarBots, type SidebarBotGroup } from '../sidebar/nav';
import { carrySession, clickedPane, openToSide } from '../sidebar/paneRow';
import { Button, Icon } from '../ui';
import { AutomationNotice } from './Automation';
import { BotAvatar } from './BotAvatar';
import { JOB_LABELS, JobMark, jobWord } from './BotCards';
import { useMinutes } from './minutes';

/** Where a row sits in the tree, for screen readers, and its place in the tab order: one stop for the whole tree. */
interface TreeItem {
  role: 'treeitem';
  tabIndex: 0 | -1;
  'aria-level': number;
  'aria-posinset': number;
  'aria-setsize': number;
  'data-tree-key': string;
}

type Row = { key: string; level: number; at: number; of: number; group: SidebarBotGroup } & ({ kind: 'bot' } | { kind: 'ended'; open: boolean } | { kind: 'job'; entry: OpenJob });

/** A pointer that rests this long is parked there, not aiming at a row. */
const POINTER_RESTS_MS = 3000;

const endedKey = (botId: string): string => `${botId}:ended`;
const openBotOrSettings = (bot: Bot, pane?: 'right'): void => { if (!bot.archived) void openBot(bot.id, pane).catch(toastError); else editBot(bot.id); };

/** Lets a row be dragged into the workspace, as a session's row is, once there is a session to show. */
function useSessionDrag(sessionId: string | undefined): { dragging: boolean; drag: HTMLAttributes<HTMLElement> } {
  const [dragging, setDragging] = useState(false);
  return {
    dragging,
    drag: sessionId ? { draggable: true, onDragStart: (e) => { carrySession(e, sessionId); setDragging(true); }, onDragEnd: () => setDragging(false) } : {}
  };
}

/** The rows on screen, in order. */
function rowsOf(groups: SidebarBotGroup[], sessions: SessionMeta[]): Row[] {
  return groups.flatMap((group, index): Row[] => {
    const { bot, open, ended, expanded, endedShown } = group;
    const head: Row = { kind: 'bot', key: bot.id, level: 1, at: index + 1, of: groups.length, group };
    if (!expanded) return [head];
    const of = open.length + (ended.length ? 1 : 0);
    const jobs = open.map((entry, at): Row => ({ kind: 'job', key: entry.job.id, level: 2, at: at + 1, of, group, entry }));
    if (!ended.length) return [head, ...jobs];
    return [head, ...jobs, { kind: 'ended', key: endedKey(bot.id), level: 2, at: of, of, group, open: endedShown }, ...(endedShown ? ended.map((job, at): Row => ({ kind: 'job', key: job.id, level: 3, at: at + 1, of: ended.length, group, entry: withStatus(job, sessions) })) : [])];
  });
}

/** Arrow keys as in any tree. With Ctrl they switch sessions, which the window handles. */
function onTreeKey(e: KeyboardEvent<HTMLElement>): void {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const at = items.findIndex((item) => item === e.target);
  const item = items[at];
  if (!item) return;
  const level = Number(item.getAttribute('aria-level'));
  const expanded = item.getAttribute('aria-expanded');
  const go = (next: HTMLElement | undefined) => next?.focus();
  const fold = () => (item.matches('[data-fold]') ? item : item.querySelector<HTMLElement>('[data-fold]'))?.click();
  switch (e.key) {
    case 'ArrowDown': go(items[at + 1]); break;
    case 'ArrowUp': go(items[at - 1]); break;
    case 'Home': go(items[0]); break;
    case 'End': go(items.at(-1)); break;
    case 'ArrowRight': if (expanded === 'false') fold(); else if (expanded === 'true') go(items[at + 1]); break;
    case 'ArrowLeft': if (expanded === 'true') fold(); else go(items.slice(0, at).findLast((other) => Number(other.getAttribute('aria-level')) < level)); break;
    case 'Enter': case ' ': item.click(); break;
    default: return;
  }
  e.preventDefault();
}

export function BotRows({ sessions: all, archived }: { sessions: SessionMeta[]; archived: boolean }) {
  const { bots, jobs, showEnded, loaded, problem } = useBots();
  const sessions = useMemo(() => all.filter((session) => session.bot), [all]);
  const expanded = useStore((s) => s.settings?.expandedBots);
  const activeId = useStore((s) => (s.view === 'chat' ? s.activeId : null));
  const panes = useStore((s) => (s.view === 'chat' && s.layout.panes.length > 1 ? s.layout.panes : null));
  // While the pointer moves over the list its jobs keep their order, so a click lands on the row it was aimed at.
  const [held, setHeld] = useState<string[] | null>(null);
  const rests = useRef<number | undefined>(undefined);
  const release = () => { window.clearTimeout(rests.current); setHeld(null); };
  useEffect(() => () => window.clearTimeout(rests.current), []);
  const groups = useMemo(() => groupSidebarBots({ bots, jobs, showEnded }, sessions, { archived, expanded, held }), [bots, jobs, showEnded, sessions, archived, expanded, held]);
  const rows = useMemo(() => rowsOf(groups, sessions), [groups, sessions]);

  const tagOf = (id: string | null) => (id ? sessions.find((session) => session.id === id)?.bot : undefined);
  /** The row a session belongs to: its job's, or its bot's while that is folded away. */
  const keyOf = (id: string | null) => {
    const owner = tagOf(id);
    const jobId = owner && owner.role !== 'chat' ? owner.jobId : undefined;
    return rows.some((row) => row.key === jobId) ? jobId : owner?.botId;
  };
  const tag = tagOf(activeId);
  const activeKey = keyOf(activeId);
  // Rows another split pane shows, with a quieter marker than the active one.
  const inPane = new Set(panes?.flatMap((pane) => (pane.sessionId === activeId ? [] : keyOf(pane.sessionId) ?? [])));

  const tree = useRef<HTMLDivElement>(null);
  const focused = useRef<{ key: string; botId: string } | null>(null);
  const [stop, setStop] = useState<string | null>(null);
  const tabStop = [stop, activeKey].find((key) => rows.some((row) => row.key === key)) ?? rows[0]?.key;
  // A job that ends takes its row with it; the keyboard stays with its bot instead of falling out of the list.
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || document.activeElement !== document.body || rows.some((row) => row.key === last.key)) return;
    tree.current?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(last.botId)}"]`)?.focus();
  }, [rows]);

  if (problem) return <div className="bots-empty" role="alert">{problem}</div>;
  if (!loaded) return null;
  if (!rows.length) {
    return <div className="bots-empty">
      {archived ? 'No archived bots.' : <>
        <span>A bot is a teammate for one area of your work. Tell it what you need; it opens the sessions, follows them up and cleans up after itself.</span>
        <Button variant="primary" size="sm" icon="plus" onClick={() => editBot()}>New bot</Button>
      </>}
    </div>;
  }
  return <>
    {!archived && <AutomationNotice />}
    <div
      ref={tree} className="bot-tree" role="tree" aria-label={archived ? 'Archived bots and their jobs' : 'Bots and their jobs'} data-testid="bot-tree" onKeyDown={onTreeKey}
      onPointerMove={() => {
        window.clearTimeout(rests.current);
        rests.current = window.setTimeout(release, POINTER_RESTS_MS);
        if (!held) setHeld(groups.flatMap((group) => group.open.map(({ job }) => job.id)));
      }}
      onPointerLeave={release}
      onFocus={(e) => {
        const key = (e.target as HTMLElement).dataset.treeKey;
        const row = rows.find((entry) => entry.key === key);
        if (row) { focused.current = { key: row.key, botId: row.group.bot.id }; setStop(row.key); }
      }}
      // A window in the background keeps its focused element, and so its place.
      onBlur={(e) => { if (document.activeElement !== e.target) focused.current = null; }}
    >
      {rows.map((row, index) => {
        const { bot } = row.group;
        const item: TreeItem = { role: 'treeitem', tabIndex: row.key === tabStop ? 0 : -1, 'aria-level': row.level, 'aria-posinset': row.at, 'aria-setsize': row.of, 'data-tree-key': row.key };
        const active = row.key === activeKey;
        const last = rows[index + 1]?.kind !== 'job' && rows[index + 1]?.kind !== 'ended';
        if (row.kind === 'job') return <JobRow key={row.key} item={item} bot={bot} entry={row.entry} active={active} inPane={!active && inPane.has(row.key)} last={last} />;
        if (row.kind === 'bot') return <BotRow key={row.key} item={item} group={row.group} sessions={sessions} active={active} inPane={!active && inPane.has(row.key)} holdsActive={!active && tag?.botId === bot.id} />;
        const count = row.group.ended.length;
        const toggle = () => useBots.setState({ showEnded: row.open ? showEnded.filter((id) => id !== bot.id) : [...showEnded, bot.id] });
        return (
          <div key={row.key} {...item} className={`bot-job-row ended${last ? ' last' : ''}`} data-testid="bot-ended" aria-expanded={row.open} aria-label={`Ended jobs, ${count}`} title={count >= ENDED_JOBS_SHOWN ? `The last ${count} ended jobs` : undefined} data-fold onClick={toggle}>
            <span className="bot-job-mark" aria-hidden><Icon name={row.open ? 'chevron' : 'chevronRight'} size={12} /></span>
            <span className="bot-job-title">Ended</span>
            <span className="bot-job-state">{count}</span>
          </div>
        );
      })}
    </div>
  </>;
}

function BotRow({ item, group: { bot, open: openJobs, ended, expanded }, sessions, active, inPane, holdsActive }: { item: TreeItem; group: SidebarBotGroup; sessions: SessionMeta[]; active: boolean; inPane: boolean; holdsActive: boolean }) {
  const chat = sessions.find((session) => session.id === bot.chatSessionId);
  const { needs, working, failed, line } = summarize(bot, openJobs.map(({ job }) => job), sessions, useBots((s) => s.decisions));
  const foldable = openJobs.length + ended.length > 0;
  const { dragging, drag } = useSessionDrag(bot.archived ? undefined : chat?.id);
  const open = (pane?: 'right') => openBotOrSettings(bot, pane);
  return (
    <div
      {...item} {...drag} data-testid="bot-row" data-session-id={bot.chatSessionId ?? undefined} data-bot-color={bot.color}
      data-status={needs ? 'awaiting' : working || chat?.status === 'running' ? 'running' : failed ? 'error' : 'idle'}
      className={`session-row bot-row${active ? ' active' : ''}${inPane ? ' in-pane' : ''}${holdsActive ? ' holds-active' : ''}${dragging ? ' dragging' : ''}${chat?.unseenAt !== undefined ? ' unseen' : ''}`}
      aria-current={active ? 'true' : undefined} aria-selected={active} aria-expanded={foldable ? expanded : undefined}
      aria-label={[bot.name, line, ...(needs > 1 ? [`${needs} waiting for you`] : []), ...(chat?.unseenAt !== undefined ? ['something new'] : [])].join(', ')}
      title={`${bot.name}: ${line}`} onClick={(e) => open(clickedPane(e))}
      onContextMenu={(e) => showContextMenu(e, [
        ...(bot.archived ? [] : [{ label: 'Open', icon: 'arrowRight' as const, onSelect: () => open() }, ...openToSide(chat?.id, () => open('right'))]),
        ...(foldable ? [{ label: expanded ? 'Hide jobs' : 'Show jobs', icon: expanded ? 'chevronRight' as const : 'chevron' as const, onSelect: () => showBotJobs(bot.id, !expanded) }] : []),
        { label: 'Settings', icon: 'settings', onSelect: () => editBot(bot.id) },
        { separator: true },
        { label: bot.archived ? 'Restore' : 'Archive', icon: bot.archived ? 'restore' : 'archive', onSelect: () => void invoke('bots:archive', { id: bot.id, archived: !bot.archived }).catch(toastError) }
      ])}
    >
      {/* The arrow keys do the same, so it is no stop of its own. */}
      {foldable ? <span className="bot-fold" data-fold data-testid="bot-fold" aria-hidden title={expanded ? 'Hide jobs' : 'Show jobs'} onClick={(e) => { e.stopPropagation(); showBotJobs(bot.id, !expanded); }}>
        <Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
      </span> : <span className="bot-fold" aria-hidden />}
      <div className="session-pin"><BotAvatar bot={bot} /></div>
      <div className="session-main">
        <div className="session-heading">
          <div className="session-title">
            {chat?.unseenAt !== undefined && <span className="session-unseen-dot" data-testid="bot-unseen" title="Something new since you last looked" />}
            <span className="session-label-name">{bot.name}</span>
          </div>
          {chat && <span className="session-time">{relTime(chat.lastUserMessageAt ?? chat.updatedAt)}</span>}
        </div>
        <div className="bot-line"><span>{line}</span>{needs > 0 && <span className="bot-needs" title={`${needs} waiting for you`}>{needs}</span>}</div>
      </div>
    </div>
  );
}

function JobRow({ item, bot, entry, active, inPane, last }: { item: TreeItem; bot: Bot; entry: OpenJob; active: boolean; inPane: boolean; last: boolean }) {
  useMinutes();
  const { job, status, sessions } = entry;
  const state = jobWord(entry);
  const [first] = sessions;
  const detail = jobDetail(job, status, sessions, mergesItself(job, bot));
  const { dragging, drag } = useSessionDrag(first?.id);
  // Without a session there is only the bot to ask about it.
  const open = (pane?: 'right') => { if (first) void useStore.getState().setActive(first.id, pane).catch(toastError); else openBotOrSettings(bot, pane); };
  return (
    <div
      {...item} {...drag} data-testid="bot-job-row" data-job-id={job.id} data-session-id={first?.id} data-status={status} data-bot-color={bot.color}
      className={`bot-job-row${active ? ' active' : ''}${inPane ? ' in-pane' : ''}${dragging ? ' dragging' : ''}${last ? ' last' : ''}`} aria-current={active ? 'true' : undefined} aria-selected={active}
      aria-label={[job.title, state, ...(status === 'needs-you' && state !== JOB_LABELS[status] ? [JOB_LABELS[status]] : [])].join(', ')}
      title={`${job.title}\n${detail}${first ? '' : `\nNo session to open. Opens ${bot.name} instead.`}`}
      onClick={(e) => open(clickedPane(e))}
      onContextMenu={(e) => { if (first) showContextMenu(e, openToSide(first.id, () => open('right'))); }}
    >
      <span className="bot-job-mark" aria-hidden><JobMark status={status} /></span>
      <span className="bot-job-title">{job.title}</span>
      <span className="bot-job-state">{state}</span>
    </div>
  );
}
