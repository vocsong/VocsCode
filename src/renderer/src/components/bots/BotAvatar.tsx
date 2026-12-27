import type { Bot } from '../../../../shared/bots';
import './bots.css';

const graphemes = new Intl.Segmenter();
/** One whole character, so a name that opens with an emoji keeps it in one piece. */
const initial = (name: string): string => graphemes.segment(name.trim())[Symbol.iterator]().next().value?.segment.toUpperCase() ?? '?';

/** A bot's face: its initial on its own colour. */
export function BotAvatar({ bot, small }: { bot: Pick<Bot, 'name' | 'color'>; small?: boolean }) {
  return <span className={`bot-avatar${small ? ' small' : ''}`} data-bot-color={bot.color} aria-hidden>{initial(bot.name)}</span>;
}
