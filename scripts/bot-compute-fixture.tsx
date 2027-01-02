import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { BotCompute } from '../src/renderer/src/components/bots/BotCompute';
import type { BotComputeCommand, BotComputeView } from '../src/shared/bot-compute-view';

const initial: BotComputeView = {
  botId: 'bot', local: 'pc', hosting: false, cap: 3, relay: false, relayPeers: [],
  inherited: { runtime: 'Pi', model: 'Atlas', limit: 2 },
  machines: [{ id: 'pc', label: 'PC', online: true, settings: {} }, { id: 'mac', label: 'Mac', online: false, settings: {} }],
  peers: [{ id: 'pc', label: 'Studio PC', links: [{ project: 'Studio', checkout: '~/Studio', grant: 'grant' }] }], jobs: [],
};
let view: BotComputeView | null = null;
const commands: BotComputeCommand[] = [];
const listeners = new Set<() => void>();
function publish(change: Partial<BotComputeView>) {
  view = { ...initial, ...change };
  listeners.forEach(notify => notify());
}
function live(connected: boolean) {
  publish({ machines: initial.machines.map(m => m.id === 'mac' ? { ...m, online: connected } : m), jobs: [{
    id: 'job', title: 'Check the build', machine: 'mac', label: 'Mac', state: 'Awaiting approval',
    lastUpdate: 1800000000000, delivery: 'accepted', connected, controls: ['resume', 'answer', 'stop', 'followUp'],
    history: [{ kind: 'tool', text: 'Run unit tests' }, { kind: 'assistant', text: 'Build passed' },
      { kind: 'diff', text: '+ export const ready = true;' }, { kind: 'pr', text: 'Review #42', url: 'https://github.com/example/studio/pull/42' },
      { kind: 'approval', text: 'Merge #42 into develop?', approval: 'merge' },
      ...(connected ? [{ kind: 'connection' as const, text: 'Reconnected' }] : [])],
  }] });
}
createRoot(document.getElementById('root')!).render(<BotCompute botId="bot" port={{
  snapshot: () => view,
  subscribe: notify => { listeners.add(notify); Object.assign(window, { ready: true }); return () => { listeners.delete(notify); }; },
  command: async (_, command) => { commands.push(command); },
}} />);
Object.assign(window, { publish, live, commands });
