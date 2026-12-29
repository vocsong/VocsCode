import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { expect, it } from 'vitest';
import { isolatedEnv, seedSettings } from './e2e-ui';
import { connectors } from '../src/shared/connectors';

it.runIf(process.env.HARNESS_E2E === '1')('browses by keyboard, discovers fixture tools and removes the shared connector', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-connectors-'));
  const shots = path.join(__dirname, 'artifacts');
  await fs.mkdir(shots, { recursive: true });
  await fs.mkdir(path.join(home, 'AppData', 'Roaming'), { recursive: true });
  await fs.mkdir(path.join(home, 'AppData', 'Local'), { recursive: true });
  await fs.writeFile(path.join(home, 'settings.json'), seedSettings(home, { theme: 'dark' }));
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron') as string,
    args: [path.resolve(__dirname, '../out/main/index.js')], env: isolatedEnv(home, { HOME: home, USERPROFILE: home }) });
  try {
    const win = await app.firstWindow();
    win.setDefaultTimeout(12_000);
    await app.evaluate(() => {
      const original = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (!String(input).startsWith('https://mcp.deepwiki.com/')) return original(input, init);
        const { id, method } = JSON.parse(String(init?.body));
        if (id === undefined) return new Response(null, { status: 202 });
        const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
        return Response.json({ jsonrpc: '2.0', id, result });
      };
    });
    await win.click('.sidebar-link:has-text("MCP")');
    await win.waitForSelector('.connector-tile');
    expect(await win.locator('.connector-tile').count()).toBe(connectors.length);
    for (const width of [1400, 860]) {
      await app.evaluate(({ BrowserWindow }, w) => { const window = BrowserWindow.getAllWindows().find(b => b.isVisible())!; window.unmaximize(); window.setSize(w, 860); }, width);
      await win.waitForTimeout(350);
      expect(await win.locator('.mcp-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await win.locator('.mcp-page').screenshot({ path: path.join(shots, `connectors-${width}.png`) });
    }
    await win.getByRole('button', { name: 'Productivity', exact: true }).press('Enter');
    expect(await win.locator('.connector-tile').count()).toBe(connectors.filter(c => c.category === 'Productivity').length);
    await win.getByRole('button', { name: 'All', exact: true }).press('Enter');
    await win.getByTitle('Connect Linear').click();
    const remember = win.getByRole('checkbox', { name: /Remember on this computer/ });
    expect(await remember.isChecked()).toBe(false);
    await remember.check();
    await win.getByRole('dialog').screenshot({ path: path.join(shots, 'connector-consent.png') });
    await win.keyboard.press('Escape');
    await remember.waitFor({ state: 'detached' });
    const search = win.getByRole('textbox', { name: 'Search connectors' });
    await search.fill('DeepWiki');
    expect(await win.locator('.connector-tile').count()).toBe(1);
    const action = win.getByTitle('Connect DeepWiki');
    await action.focus();
    await win.keyboard.press('Enter');
    await win.getByText('Test and add', { exact: true }).click();
    await win.getByText('Edit & test', { exact: true }).waitFor();
    await win.locator('.mcp-card').filter({ hasText: 'DeepWiki' }).getByTitle('Remove').click();
    await win.getByRole('button', { name: 'Remove', exact: true }).last().click();
    await win.getByText('Edit & test', { exact: true }).waitFor({ state: 'detached' });
    expect(JSON.parse(await fs.readFile(path.join(home, 'settings.json'), 'utf8')).mcpServers).toEqual([]);
    const external = path.join(home, '.cursor', 'mcp.json');
    const fixture = JSON.stringify({ mcpServers: { docs: { url: 'https://example.invalid/mcp' }, private: { url: 'https://example.invalid/mcp', headers: { Authorization: 'test-canary' } } } });
    await fs.mkdir(path.dirname(external), { recursive: true });
    await fs.writeFile(external, fixture);
    await win.getByText('Browse', { exact: true }).click();
    await win.getByText('Refresh', { exact: true }).click();
    await win.getByText('Review 2 from Cursor').click();
    expect(await win.locator('.mcp-page').innerText()).not.toContain('test-canary');
    await win.getByRole('button', { name: 'Share', exact: true }).click();
    expect(JSON.parse(await fs.readFile(path.join(home, 'settings.json'), 'utf8')).mcpServers).toEqual([]);
    await win.getByRole('button', { name: 'Share', exact: true }).last().click();
    await win.getByText('Edit & test', { exact: true }).waitFor();
    expect(await fs.readFile(external, 'utf8')).toBe(fixture);
  } finally {
    await app.close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
}, 90_000);
