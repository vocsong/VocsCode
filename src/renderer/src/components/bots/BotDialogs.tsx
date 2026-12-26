import { lazy, Suspense } from 'react';
import { useBots } from '../../store/bots';

const BotEditor = lazy(() => import('./BotEditor').then(({ BotEditor }) => ({ default: BotEditor })));
const LeftoversDialog = lazy(() => import('./LeftoversDialog').then(({ LeftoversDialog }) => ({ default: LeftoversDialog })));

/** The bot dialogs, opened from the sidebar, a bot's header, its panel or the palette. */
export function BotDialogs() {
  const { editor, leftovers, bots } = useBots();
  const bot = editor?.botId ? bots.find((entry) => entry.id === editor.botId) : undefined;
  return <Suspense fallback={null}>
    {editor && (!editor.botId || bot) && <BotEditor bot={bot} onClose={() => useBots.setState({ editor: null })} />}
    {leftovers && <LeftoversDialog key={leftovers} root={leftovers} onClose={() => useBots.setState({ leftovers: null })} />}
  </Suspense>;
}
