/** A usage limit that keeps a bot or a job waiting: what it says, and what the user can decide. */
import { useState } from 'react';
import { limitText, type BotLimit } from '../../../../shared/bot-limits';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { useBots } from '../../store/bots';
import type { SessionMeta } from '../../../../shared/types';
import { Button, Icon } from '../ui';
import './bots.css';

export type LimitAction = 'continue' | 'hold';

/** The same two on a job's card and in its bot's chat. `starts`: it has not begun yet, so there is nothing to keep it from continuing. */
export function LimitButtons({ limit, busy, starts, run }: { limit: BotLimit; busy: boolean; starts?: boolean; run: (action: LimitAction) => void }) {
  return (
    <>
      <Button size="sm" disabled={busy} title="Tries right away, for example after you bought credits or switched account" onClick={() => run('continue')}>{starts ? 'Start now' : 'Continue now'}</Button>
      {!limit.off && !starts && <Button size="sm" variant="ghost" disabled={busy} title="Stays paused after the reset, until you continue it" onClick={() => run('hold')}>Don’t continue</Button>}
    </>
  );
}

/** Above the composer of a bot's chat, for as long as the bot itself can't answer by itself. */
export function BotLimitStrip({ session }: { session: SessionMeta }) {
  const bot = useBots((s) => (session.bot?.role === 'chat' ? s.bots.find((entry) => entry.id === session.bot?.botId) : undefined));
  const [busy, setBusy] = useState(false);
  if (!bot?.limit) return null;
  const run = async (action: LimitAction) => {
    setBusy(true);
    try { useStore.getState().toast((await invoke('bots:limit', { id: bot.id, action })).message, 'success'); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  return (
    <div className="ongoing-strip bot-limit" role="status" data-testid="bot-limit" data-needs={bot.limit.needsYou && !bot.limit.off ? true : undefined}>
      <div className="ongoing-head">
        <Icon name="pause" size={12} />
        <span className="bot-limit-text">{limitText(bot.limit)}</span>
        <span className="bot-limit-actions"><LimitButtons limit={bot.limit} busy={busy} run={(action) => void run(action)} /></span>
      </div>
    </div>
  );
}
