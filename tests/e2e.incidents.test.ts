import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launchBotsApp } from './support/bots-app';

it.runIf(process.env.VOCS_CODE_E2E_UI === '1')('drains local diagnostics on desktop restart', async () => {
  const world = await launchBotsApp({ answer: () => ({ text: 'unused' }) });
  try {
    await world.win.evaluate(() => {
      for (let i = 0; i < 100; i++) window.dispatchEvent(new ErrorEvent('error', {
        message: 'ResizeObserver loop completed with undelivered notifications.', cancelable: true, filename: 'private-canary'
      }));
    });
    await expect(world.invoke('fs:readImageExternal', { path: join(world.dir, 'private-canary.png') })).rejects.toThrow();
    await world.win.waitForTimeout(5500);
    await world.relaunch();
    const text = await readFile(join(world.dir, 'data', 'logs', 'incidents.jsonl'), 'utf8');
    expect(text).not.toContain('private-canary');
    const records = text.trim().split('\n').map(line => JSON.parse(line));
    expect(records.some(r => r.counts.resize?.count >= 100)).toBe(true);
    expect(records.some(r => Object.values<number>(r.observers ?? {}).reduce((a, b) => a + b, 0) >= 100)).toBe(true);
    expect(records.some(r => r.counts.imageMissing?.count >= 1)).toBe(true);
  } finally {
    await world.close();
  }
}, 120_000);
