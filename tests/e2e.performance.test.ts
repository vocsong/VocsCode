/** Real Electron coverage for long streaming histories and first-use workspace chunks. No provider. */
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import { expectQuietWindow, isolatedEnv, openAnalytics, RUNNER_WINDOW, seedSettings } from './e2e-ui';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

describe.skipIf(process.env.VOCS_CODE_E2E_UI !== '1')('performance boundaries in Electron', () => {
  it('streams into a windowed history and opens each deferred workspace on first use', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-perf-e2e-'));
    const userData = path.join(temp, 'profile');
    const project = path.join(temp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project);
    const session: SessionMeta = { id: 's_perf', title: 'Performance fixture', createdAt: 1, updatedAt: 1,
      cwd: project, config: { harness: 'native', permissionMode: 'ask', projectRoot: project }, status: 'idle',
      harnessRef: {}, usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0 } };
    const items: TranscriptItem[] = Array.from({ length: 2_000 }, (_, i) => ({
      id: `old-${i}`, kind: 'assistant', ts: i + 1, text: `Historical answer ${i}`,
    }));
    items.push({ id: 'closed', kind: 'turn', ts: 2_001, status: 'completed' },
      { id: 'prompt', kind: 'user', ts: 2_002, text: 'Continue the performance fixture' },
      { id: 'live', kind: 'assistant', ts: 2_003, text: 'Streaming fixture: ' });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'standard', windowBounds: RUNNER_WINDOW }));
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', session.id), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', session.id, 'transcript.jsonl'), items.map((item) => JSON.stringify(item)).join('\n') + '\n');
    const app = await electron.launch({ executablePath: require('electron') as string,
      args: [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`], env: isolatedEnv(userData), timeout: 60_000 });
    try {
      const win = await app.firstWindow();
      const errors: string[] = [];
      win.on('pageerror', (error) => errors.push(error.message));
      await win.getByText('Streaming fixture:', { exact: true }).waitFor({ timeout: 60_000 });
      await expectQuietWindow(app);
      expect(await win.locator('.msg-assistant').count()).toBeLessThan(100);
      await app.evaluate(({ BrowserWindow }, id) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        for (let i = 0; i < 100; i++) contents.send('push:sessionEvent', {
          sessionId: id, ts: 3_000 + i, event: { type: 'item.delta', id: 'live', textDelta: `${i},` },
        });
      }, session.id);
      const expected = 'Streaming fixture: ' + Array.from({ length: 100 }, (_, i) => `${i},`).join('');
      await win.getByText(expected, { exact: true }).waitFor();
      await win.getByRole('button', { name: 'Settings', exact: true }).click();
      await win.getByRole('searchbox', { name: 'Search settings' }).waitFor();
      await win.getByRole('button', { name: 'Back to workspace', exact: true }).click();
      await win.getByText(expected, { exact: true }).waitFor();
      await app.evaluate(({ BrowserWindow }, id) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        for (let i = 0; i < 100; i++) contents.send('push:sessionEvent', {
          sessionId: id, ts: 4_000 + i, event: { type: 'item.upsert', item: { id: `append-${i}`, kind: 'assistant', ts: 4_000 + i, text: `New answer ${i}` } },
        });
        contents.send('push:sessionEvent', { sessionId: id, ts: 4_100,
          event: { type: 'item.delta', id: 'append-99', textDelta: ' completed' } });
      }, session.id);
      await win.getByText('New answer 99 completed', { exact: true }).waitFor();
      expect(await win.locator('.msg-assistant').count()).toBeLessThan(100);
      await win.getByRole('button', { name: 'Settings', exact: true }).click();
      await win.getByRole('searchbox', { name: 'Search settings' }).waitFor();
      await win.getByRole('button', { name: 'Back to workspace', exact: true }).click();
      await win.getByText('New answer 99 completed', { exact: true }).waitFor();
      await openAnalytics(win);
      await win.getByRole('button', { name: 'Skills', exact: true }).click();
      await win.getByRole('tablist', { name: 'Skill libraries' }).waitFor();
      await win.getByRole('button', { name: 'MCP', exact: true }).click();
      await win.locator('.mcp-body').waitFor();
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      await fs.rm(temp, { recursive: true, force: true });
    }
  }, 120_000);
});
