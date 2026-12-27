/** The sidebar's Bots list: one row per bot, the most recently used first. */
import { useMemo } from 'react';
import type { SessionMeta } from '../../../../shared/types';
import { invoke } from '../../api';
import { relTime } from '../../format';
import { sortSessionRows } from '../../sessionOrder';
import { toastError, useStore } from '../../store';
import { editBot, openBot, summarize, useBots } from '../../store/bots';
import { showContextMenu } from '../ContextMenu';
import { Button } from '../ui';
import { BotAvatar } from './BotAvatar';

export function BotRows({ sessions, archived }: { sessions: SessionMeta[]; archived: boolean }) {
  const { bots, jobs, loaded, problem } = useBots();
  const activeId = useStore((s) => s.activeId);
  const view = useStore((s) => s.view);
  // A job's session opened from its card still belongs to this bot.
  const activeBot = view === 'chat' ? sessions.find((session) => session.id === activeId)?.bot?.botId : undefined;
  const rows = useMemo(() => {
    const shown = bots.filter((bot) => !!bot.archived === archived);
    const order = sortSessionRows(sessions.filter((session) => session.bot?.role === 'chat')).map((session) => session.id);
    const rank = (id: string | null) => { const at = id ? order.indexOf(id) : -1; return at < 0 ? order.length : at; };
    return shown.sort((a, b) => rank(a.chatSessionId) - rank(b.chatSessionId) || b.createdAt - a.createdAt);
  }, [bots, sessions, archived]);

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
  return <>{rows.map((bot) => {
    const chat = sessions.find((session) => session.id === bot.chatSessionId);
    const { needs, working, failed, line } = summarize(bot, jobs, sessions);
    const active = activeBot === bot.id;
    const open = () => { if (!bot.archived) void openBot(bot.id).catch(toastError); else editBot(bot.id); };
    return (
      <div
        key={bot.id} role="button" tabIndex={0} data-testid="bot-row" data-session-id={bot.chatSessionId ?? undefined} data-bot-color={bot.color}
        data-status={needs ? 'awaiting' : working || chat?.status === 'running' ? 'running' : failed ? 'error' : 'idle'}
        className={`session-row bot-row${active ? ' active' : ''}${chat?.unseenAt !== undefined ? ' unseen' : ''}`} aria-current={active ? 'true' : undefined}
        title={`${bot.name}: ${line}`} onClick={open}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}
        onContextMenu={(e) => showContextMenu(e, [
          ...(bot.archived ? [] : [{ label: 'Open', icon: 'arrowRight' as const, onSelect: open }]),
          { label: 'Settings', icon: 'settings', onSelect: () => editBot(bot.id) },
          { separator: true },
          { label: bot.archived ? 'Restore' : 'Archive', icon: bot.archived ? 'restore' : 'archive', onSelect: () => void invoke('bots:archive', { id: bot.id, archived: !bot.archived }).catch(toastError) }
        ])}
      >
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
  })}</>;
}
