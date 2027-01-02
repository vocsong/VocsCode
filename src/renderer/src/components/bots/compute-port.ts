import type { BotComputePort, BotComputeView } from '@shared/bot-compute-view';
import { canInvoke, invoke } from '../../api';

/** Only the mounted bot panel reads its own projection. Never apply an older read over a command. */
export function computePort(id: string): BotComputePort | undefined {
  if (!canInvoke('bots:compute')) return;
  let view: BotComputeView | null = null;
  let revision = 0;
  const listeners = new Set<() => void>();
  function publish(value: BotComputeView | null, version: number) {
    if (version !== revision || value && value.botId !== id) return;
    view = value;
    listeners.forEach(notify => notify());
  }
  return {
    snapshot: () => view,
    subscribe(notify) {
      listeners.add(notify);
      let alive = true;
      let timer: number | undefined;
      async function read() {
        const version = revision;
        const value = await invoke('bots:compute', { id }).catch(() => {
          if (alive) timer = window.setTimeout(() => void read(), 3000);
          return null;
        });
        if (!alive) return;
        publish(value, version);
        if (value) timer = window.setTimeout(() => void read(), 750);
      }
      void read();
      return () => { alive = false; window.clearTimeout(timer); listeners.delete(notify); };
    },
    async command(bot, command) {
      if (bot !== id) throw Error('Wrong bot');
      const value = await invoke('bots:compute', { id, command });
      publish(value, ++revision);
    },
  };
}
