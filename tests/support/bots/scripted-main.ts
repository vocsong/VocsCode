/** Separate test-only Electron main entry for PREVIEW-03/06 scripted desktop E2E.
 *  Never bundled into out/main/index.js or packaged installers.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDesktopApp } from '../../../src/main/index';
import type { ScriptedBotRunner } from '../../../src/main/bots/scripted-seam';

const projects = new Map<string, string>([
  ['repo-a', 'Synthetic repo-a fixture content'],
  ['repo-b', 'Synthetic repo-b fixture content']
]);

const runner: ScriptedBotRunner = {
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

const here = path.dirname(fileURLToPath(import.meta.url));
startDesktopApp({
  scriptedBots: runner,
  assetDir: path.resolve(here, '../../out/main')
});
