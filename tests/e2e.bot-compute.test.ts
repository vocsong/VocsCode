import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { git, launchBotsApp, type BotsAppOptions } from './support/bots-app';

// Both profiles run on the test OS. The host role does not simulate macOS APIs.
async function launchPair(chat: BotsAppOptions['answer'], work: BotsAppOptions['answer']) {
  const pc = await launchBotsApp({ answer: chat });
  try {
    const host = await launchBotsApp({ answer: work });
    try {
      // Align only fixture commits, before linking. Never use the PC working tree as a remote.
      git(host.project, 'remote', 'set-url', 'origin', pc.origin);
      git(host.project, 'fetch', '-q', 'origin');
      git(host.project, 'switch', '-C', 'main', 'origin/main');
      return { pc, host, close: () => host.close().finally(() => pc.close()) };
    } catch (error) {
      await host.close();
      throw error;
    }
  } catch (error) {
    await pc.close();
    throw error;
  }
}

it.runIf(process.env.VOCS_CODE_E2E_UI === '1')('isolates compute profiles and checkouts across controller restart', async () => {
  const unexpected = (): never => { throw new Error('No prompt expected during setup'); };
  const { pc, host, close } = await launchPair(unexpected, unexpected);
  try {
    expect(pc.dir).not.toBe(host.dir);
    expect(pc.model.url).not.toBe(host.model.url);
    expect(git(host.project, 'rev-parse', 'HEAD')).toBe(git(pc.project, 'rev-parse', 'HEAD'));
    await fs.appendFile(path.join(pc.project, 'README.md'), 'PC only\n');
    await pc.app.close();
    expect(await host.win.locator('.brand').first().isVisible()).toBe(true);
    await pc.relaunch({ closed: true });
    expect(git(pc.project, 'status', '--porcelain')).toContain('README.md');
    expect(git(host.project, 'status', '--porcelain')).toBe('');
  } finally {
    await close();
  }
}, 180_000);
