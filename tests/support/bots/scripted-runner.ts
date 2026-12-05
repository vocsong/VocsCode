import type { ScriptedBotRunner } from '../../../src/main/bots/scripted-seam';

/** Pure fixture; reachable only from tests or an explicitly separate test entrypoint. */
export const scriptedBotRunner: ScriptedBotRunner = {
  async run({ kind }, emit, signal) {
    if (signal.aborted) return;
    await emit({ type: 'item.upsert', item: { kind: 'info', id: 'scripted-output', ts: Date.now(), level: 'info', text: `[Scripted] Synthetic ${kind} output` } });
  }
};
