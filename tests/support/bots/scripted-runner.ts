import type { ScriptedBotRunner } from '../../../src/main/bots/scripted-seam';

/** Pure fixture; reachable only from tests or an explicitly separate test entrypoint. */
export const scriptedBotRunner: ScriptedBotRunner = {
  async run({ kind }, emit, signal) {
    if (signal.aborted) return;
    await emit({ type: 'item.upsert', item: { kind: 'info', id: 'scripted-output', ts: Date.now(), level: 'info', text: `[Scripted] Synthetic ${kind} output` } });
  }
};

/** Composable synthetic two-repo fixture runner used by the isolated scripted Electron test entrypoint. */
export function createScriptedFixtureRunner(): ScriptedBotRunner {
  const projects = new Map<string, string>([
    ['repo-a', 'Synthetic repo-a fixture content'],
    ['repo-b', 'Synthetic repo-b fixture content']
  ]);
  return {
    projects,
    async run(input, emit, signal) {
      if (signal.aborted) return;
      if (input.kind === 'conversation') {
        await emit({
          type: 'item.upsert',
          item: {
            kind: 'info',
            id: 'scripted-chat',
            ts: Date.now(),
            level: 'info',
            text: `[Scripted] Proposed review plan for "${input.text}". No job was started.`
          }
        });
        return;
      }
      const readA = await input.readProject('repo-a');
      const readB = await input.readProject('repo-b');
      const pref = input.context.preferences ?? 'none';
      await emit({
        type: 'item.upsert',
        item: {
          kind: 'info',
          id: 'scripted-job',
          ts: Date.now(),
          level: 'info',
          text: `[Scripted] Job brief: ${input.text} | repo-a=${readA ? 'readable' : 'denied'} | repo-b=${readB ? 'readable' : 'denied'} | pref=${pref}`
        }
      });
      if (input.text.includes('[HOLD]')) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    }
  };
}
