/**
 * End-to-end terminal flow: launches the built app, creates a session (no prompt, so no harness or
 * API key is needed), opens the Terminal tab, types a command into the real PTY and checks that it
 * ran in the project directory; then opens a second tab, reloads the renderer (the shells must
 * survive), closes a tab and exits a shell. Requires `npm run build`. Gated by HARNESS_E2E=1.
 * Set HARNESS_E2E_EXE to a packaged binary (dist/win-unpacked/Vocs Code.exe) to run the same flow
 * against the electron-builder output, which proves node-pty loads from the unpacked asar.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { SessionMeta } from '../src/shared/types';
import { expectQuietWindow, isolatedEnv, newSessionHarness, openNewSession, seedSettings } from './e2e-ui';
import { emptyUsage } from '../src/main/models/static-models';

const enabled = process.env.HARNESS_E2E === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

async function waitForFile(file: string, ms: number): Promise<string> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const text = await fs.readFile(file, 'utf8');
      // A shell redirect creates the file before it writes the line, so wait for content too.
      if (text.length) return text;
    } catch {
      /* not there yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${file}`);
}

describe.runIf(enabled)('electron e2e: terminal', () => {
  it('scrubs the parent session ID at boot and injects the seeded ID into its real PTY', async () => {
    const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-terminal-session-id-'));
    const sessionId = 's_terminal_env_e2e';
    const isWin = process.platform === 'win32';
    const session: SessionMeta = {
      id: sessionId, title: 'Terminal env fixture', cwd: userData, status: 'idle', createdAt: 0, updatedAt: 0,
      config: { harness: 'native', projectRoot: userData, permissionMode: 'ask' }, harnessRef: {}, usage: emptyUsage()
    };
    const packaged = process.env.HARNESS_E2E_EXE;
    let launched: ElectronApplication | undefined;
    try {
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(userData, { terminal: { shell: isWin ? 'cmd' : 'auto' } }));
      await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
      launched = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')],
        env: isolatedEnv(userData, { VOCS_CODE_SESSION_ID: 'spoofed-parent' }), timeout: 60_000
      });
      const win = await launched.firstWindow();
      // A session PTY overwrites the value even with a broken scrub, so check the main process too.
      expect.soft(await launched.evaluate(() => process.env.VOCS_CODE_SESSION_ID), 'main must not retain the parent session ID').toBeUndefined();
      await win.locator('.session-title').getByText(session.title, { exact: true }).click();
      await win.click('.panel-tab:has-text("Terminal")');
      await win.locator('.term-new button[aria-label="New terminal"]').click();
      await win.locator('.xterm-helper-textarea').waitFor({ state: 'attached', timeout: 20_000 });
      const terminalId = await win.evaluate(async (id) => {
        const term = (await window.harness.invoke('terminal:list', undefined)).find((t) => t.sessionId === id);
        if (!term) throw new Error(`No terminal for ${id}`);
        return term.id;
      }, sessionId);
      const command = isWin ? 'echo VOCS_ID=[%VOCS_CODE_SESSION_ID%]' : 'echo "VOCS_ID=[$VOCS_CODE_SESSION_ID]"';
      await win.evaluate(({ id, data }) => window.harness.invoke('terminal:input', { terminalId: id, data }), { id: terminalId, data: `${command}\r` });
      const readId = () => win.evaluate(async (id) => {
        const { lines } = await window.harness.invoke('terminal:screen', { terminalId: id });
        return lines.map((line) => /^VOCS_ID=\[(.*)\]\s*$/.exec(line)?.[1]).find((value) => value !== undefined);
      }, terminalId);
      await expect.poll(readId, { timeout: 10_000, message: 'the real PTY must print a session ID result' }).not.toBeUndefined();
      expect(await readId(), 'the session PTY must print the app ID, not the launch environment').toBe(sessionId);
    } finally {
      await launched?.close();
      await fs.rm(userData, { recursive: true, force: true });
    }
  }, 120_000);

  it('types into a real PTY, keeps shells across a reload, closes and exits tabs', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-e2e-terminal-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# terminal project\n');
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE' && k !== 'ANTHROPIC_BASE_URL' && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')) env[k] = v;
    env.VOCS_CODE_USER_DATA = userData;
    env.VOCS_CODE_DEBUG = '1';
    // Isolate git's global/system config so the guided "tell git who you are" step is deterministic
    // even on a machine that already has a user.name (CI runners, dev boxes).
    env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
    env.GIT_CONFIG_NOSYSTEM = '1';

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      // The single-instance lock is taken before VOCS_CODE_USER_DATA applies; the Chromium switch isolates a packaged run.
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')],
      env,
      timeout: 60_000
    });
    expect(await app.evaluate(({ app: electronApp }) => electronApp.getName())).toBe('Vocs Code');
    const mainLog: string[] = [];
    app.process().stdout?.on('data', (d: Buffer) => mainLog.push(d.toString()));
    app.process().stderr?.on('data', (d: Buffer) => mainLog.push(d.toString()));
    const win: Page = await app.firstWindow();
    // Only now is there a window to ask: launch() resolves as soon as the main process is up.
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle())).toBe('Vocs Code');
    // Suites run off-screen and inactive so a test run does not disturb the desktop; the app's
    // window is the thing to check, since that is invisible from the page.
    await expectQuietWindow(app);
    const consoleLines: string[] = [];
    const watch = (p: Page) => {
      p.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));
      p.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));
    };
    watch(win);
    await win.waitForSelector('.brand', { timeout: 60_000 });

    // The per-folder New session control must be findable before the pointer goes anywhere near
    // it: a 0-opacity icon reads as absent to anyone scanning the sidebar.
    const newSession = win.getByTestId('new-session').first();
    await newSession.waitFor({ timeout: 60_000 });
    expect(await newSession.evaluate((el) => getComputedStyle(el).opacity), 'the New session icon is visible without hover').toBe('1');
    // And it reads as "new session" (a chat bubble with a plus), not a bare plus.
    expect(await newSession.locator('svg').getAttribute('data-icon'), 'the New session control uses the session-plus icon').toBe('sessionPlus');

    try {
      // A session with no prompt: nothing is sent to a harness, so this runs without any API key.
      await openNewSession(win);
      await newSessionHarness(win, 'Vocs Code Native (Built-in)').click();
      await win.click('button:has-text("Start session")');
      await win.waitForSelector('.header', { timeout: 30_000 });

      // Ctrl+Shift+N is the per-folder New session button from the keyboard: the active session
      // decides the folder, so the dialog opens on it directly. That the modal appears at all is
      // the proof no native folder picker was raised — app:pickFolder would block on it and the
      // dialog would never mount. A picker would hang this suite rather than fail it softly.
      await win.keyboard.press('Control+Shift+N');
      await win.waitForSelector('.ns-root', { timeout: 15_000 });
      const seeded = (await win.locator('.ns-root').innerText()).replace(/\\/g, '/');
      expect(seeded, 'the dialog is seeded with the folder of the session that is active').toBe(project.replace(/\\/g, '/'));
      // The header's folder menu opens on its filter box, at its own width rather than squeezed to
      // the header button's, lists the folder once with its path, and closes on Escape before the dialog.
      const headerRoot = win.locator('.ns-header-root');
      await headerRoot.locator('.ns-root-btn').click();
      const filter = win.getByRole('textbox', { name: 'Filter folders' });
      await filter.waitFor({ timeout: 15_000 });
      expect(await filter.evaluate((el) => el === document.activeElement), 'the folder filter takes focus').toBe(true);
      const menu = headerRoot.getByRole('menu').filter({ has: filter });
      const { narrow, wide } = await menu.evaluate((el) => {
        const slot = el.closest<HTMLElement>('.ns-header-root');
        const button = slot?.querySelector<HTMLElement>('.ns-root-btn');
        if (!slot || !button) throw new Error('Folder menu is missing its header trigger');
        const slotStyle = slot.getAttribute('style');
        const buttonStyle = button.getAttribute('style');
        const sample = (width: number) => {
          slot.style.width = button.style.width = `${width}px`;
          const trigger = button.getBoundingClientRect();
          const { width: menuWidth, left, right } = el.getBoundingClientRect();
          return { viewport: window.innerWidth, triggerWidth: trigger.width, triggerRight: trigger.right, menuWidth, left, right };
        };
        try {
          // Change the trigger and its containing slot, not the menu. The header is right-aligned.
          slot.style.maxWidth = 'none';
          return { narrow: sample(240), wide: sample(520) };
        } finally {
          if (slotStyle === null) slot.removeAttribute('style');
          else slot.setAttribute('style', slotStyle);
          if (buttonStyle === null) button.removeAttribute('style');
          else button.setAttribute('style', buttonStyle);
        }
      });
      const cap = Math.min(440, narrow.viewport - 32);
      const tolerance = 0.5; // CSS px: allow fractional layout rounding, not a visible width change.
      expect(wide.viewport, 'the trigger samples use the same viewport').toBe(narrow.viewport);
      expect(Math.abs(wide.triggerRight - narrow.triggerRight), 'the fixture keeps the trigger right edge fixed').toBeLessThan(tolerance);
      expect(narrow.triggerWidth, 'the narrow trigger is below the menu cap').toBeLessThan(cap - tolerance);
      expect(wide.triggerWidth, 'the wide trigger exceeds the menu cap').toBeGreaterThan(cap + tolerance);
      expect(Math.abs(wide.menuWidth - narrow.menuWidth),
        `the folder menu width is independent of the header trigger (trigger/menu: ${narrow.triggerWidth}/${narrow.menuWidth} → ${wide.triggerWidth}/${wide.menuWidth} CSS px)`
      ).toBeLessThan(tolerance);
      for (const sample of [narrow, wide]) {
        expect(Math.abs(sample.menuWidth - cap), 'the folder menu uses the viewport-aware width cap').toBeLessThan(tolerance);
        expect(Math.abs(sample.right - sample.triggerRight), 'the folder menu aligns with the trigger right edge').toBeLessThan(tolerance);
        expect(sample.left, 'the folder menu stays inside the left viewport edge').toBeGreaterThanOrEqual(-tolerance);
        expect(sample.right, 'the folder menu stays inside the right viewport edge').toBeLessThanOrEqual(sample.viewport + tolerance);
      }
      const folderRows = win.getByRole('menuitemradio');
      expect(await folderRows.count(), 'the session folder is listed once').toBe(1);
      expect((await folderRows.first().locator('.folder-choice-path').innerText()).replace(/\\/g, '/')).toBe(project.replace(/\\/g, '/'));
      await filter.fill('no-such-folder');
      await win.getByText(/No folder matches/).waitFor();
      await win.keyboard.press('Escape');
      await filter.waitFor({ state: 'detached', timeout: 15_000 });
      await win.waitForSelector('.modal');
      // This project folder has no repository, so worktree isolation is not on offer: leaving it
      // switchable only produces a session that fails with "Worktrees require a git repository."
      const isolate = win.locator('.toggle', { hasText: 'Isolate in a git worktree' });
      await isolate.locator('.muted', { hasText: 'not a git repository' }).waitFor({ timeout: 15_000 });
      expect(await isolate.locator('input').isDisabled(), 'worktree isolation is disabled for a folder with no git repository').toBe(true);
      await win.setInputFiles('.ns-prompt-box input[type=file]', path.join(project, 'README.md'));
      await win.getByText('README.md', { exact: true }).waitFor();
      await win.getByRole('button', { name: 'Remove README.md' }).click();
      expect(await win.getByText('README.md', { exact: true }).count()).toBe(0);
      await win.locator('.modal').getByRole('button', { name: 'Cancel' }).click();
      await win.waitForSelector('.modal', { state: 'detached', timeout: 15_000 });

      // The leading pin is a hover affordance, not a selection mark: the new session is the active
      // row, and it must still read as unpinned. Hovering it offers the pin.
      const sessionRow = win.locator('[data-testid="session-row"]').first();
      await sessionRow.click();
      // Move the pointer off the row: the assertion is about selection, not the hover Playwright's
      // own click leaves behind.
      await win.mouse.move(0, 0);
      const pinToggle = sessionRow.getByTestId('session-pin');
      await expect.poll(async () => pinToggle.evaluate((el) => getComputedStyle(el).visibility), { timeout: 10_000 }).toBe('hidden');
      await sessionRow.hover();
      await expect.poll(async () => pinToggle.evaluate((el) => getComputedStyle(el).visibility), { timeout: 10_000 }).toBe('visible');
      expect(await pinToggle.locator('.pin-on').evaluate((el) => getComputedStyle(el).display), 'an unpinned row offers pin').not.toBe('none');
      // Pinned, the pin stays on screen as state, and hovering it reads as the unpin action instead.
      await pinToggle.click();
      await expect.poll(async () => pinToggle.getAttribute('class'), { timeout: 10_000 }).toContain('is-pinned');
      expect(await pinToggle.getAttribute('title')).toBe('Unpin');
      expect(await pinToggle.locator('.pin-on').evaluate((el) => getComputedStyle(el).display), 'hover swaps the state pin for the unpin icon').toBe('none');
      expect(await pinToggle.locator('.pin-off').evaluate((el) => getComputedStyle(el).display)).not.toBe('none');
      await pinToggle.click(); // unpin, leaving the sidebar as the rest of the flow expects it
      await expect.poll(async () => pinToggle.getAttribute('title'), { timeout: 10_000 }).toBe('Pin to top');

      // The MCP tab keeps the global GitNexus controls first, followed by this repo's servers.
      await win.click('.panel-tab:has-text("MCP")');
      const global = win.getByTestId('mcp-global-section');
      await global.waitFor({ timeout: 20_000 });
      expect(await global.innerText()).toContain('gitnexus');
      expect(await global.innerText()).toContain('shared server');
      expect(await win.getByTestId('mcp-repo-section').innerText()).toMatch(/This repo/i);
      expect(await win.getByTestId('mcp-add-server').innerText()).toContain('Add MCP server');
      expect(await win.getByLabel('Enable GitNexus for this repo').isChecked()).toBe(true);
      expect(await win.getByLabel("Share this repo's graph with other repos").isChecked()).toBe(false);
      await win.getByTestId('gitnexus-index').waitFor();

      // The serving mode is no longer a choice: the MCP page describes the one shared server
      // instead of offering per-repo servers.
      await win.click('.sidebar-link:has-text("MCP")');
      await win.waitForSelector('.mcp-page', { timeout: 20_000 });
      expect(await win.locator('.mcp-page button:has-text("Per-repo servers")').count()).toBe(0);
      expect(await win.locator('.mcp-page button:has-text("One shared server")').count()).toBe(0);
      await win.locator('[data-testid="session-row"]').first().click();

      // The project is a brand-new folder, so the Git tab guides setup. Initializing turns the
      // guide into the branches view with the GitHub continuation; the first commit runs through
      // real git, proving the panel's actions reach the repository rather than only its own state.
      await win.click('.panel-tab:has-text("Git")');
      await win.waitForSelector('.git-setup', { timeout: 20_000 });
      expect(await win.locator('.git-setup-title').innerText()).toBe('Set up git in this folder');
      await win.click('.git-setup button:has-text("Initialize repository")');
      await win.waitForSelector('.git-setup-banner', { timeout: 20_000 });
      expect(await win.locator('.git-setup-banner .git-setup-title').innerText()).toBe('Publish this repository to GitHub');
      await fs.stat(path.join(project, '.git')); // the repository exists on disk, not just in the UI

      // With no global git identity, the commit step must ask for a name and email instead of
      // surfacing git's "Author identity unknown" — and the commit must carry them.
      await win.getByLabel('Your name').fill('Vocs Code E2E');
      await win.getByLabel('Your email').fill('e2e@example.com');
      await win.click('.git-setup-banner button:has-text("Save and commit")');
      await expect
        .poll(
          () => {
            try {
              return execFileSync('git', ['-C', project, 'rev-parse', '--verify', 'HEAD'], { stdio: 'pipe' }).toString().trim().length > 0;
            } catch {
              return false;
            }
          },
          { timeout: 20_000 }
        )
        .toBe(true);
      expect(execFileSync('git', ['-C', project, 'log', '-1', '--format=%an <%ae>'], { stdio: 'pipe' }).toString().trim()).toBe('Vocs Code E2E <e2e@example.com>');
      expect(await win.locator('.git-setup-banner').innerText()).toContain('Connect a GitHub repository');

      // A `!` draft with no terminal yet opens one and runs the command there; the agent is not involved.
      await win.fill('.composer textarea', '!echo first-bang > first-bang.txt');
      await win.press('.composer textarea', 'Enter');
      const firstBang = await waitForFile(path.join(project, 'first-bang.txt'), 20_000);
      expect(firstBang.replace(/\0|﻿|�/g, '')).toMatch(/first-bang/);

      // The Terminal tab now shows that shell; xterm mounts with its hidden textarea.
      await win.click('.panel-tab:has-text("Terminal")');
      await win.waitForSelector('.term-tab', { timeout: 20_000 });
      await win.waitForSelector('.term-view .xterm .xterm-helper-textarea', { timeout: 20_000 });
      expect(await win.locator('.term-tab').count()).toBe(1);

      // Keystrokes reach the PTY and the shell runs in the project directory.
      await win.locator('.xterm-helper-textarea').focus();
      // The earlier ! command has already run in this shell, so its prompt is ready.
      await win.keyboard.type('echo ok > vocs-marker.txt');
      await win.keyboard.press('Enter');
      const marker = await waitForFile(path.join(project, 'vocs-marker.txt'), 20_000);
      // Windows PowerShell redirects as UTF-16LE with a BOM; strip the NULs so the match is shell-agnostic.
      expect(marker.replace(/\0|﻿|�/g, '')).toMatch(/ok/);

      // The tab strip shows the shell's directory; "send to agent" drops the screen into the composer.
      expect(await win.locator('.term-cwd').innerText()).toBe('project');
      await win.click('button[aria-label="Send output to agent"]');
      await expect.poll(async () => win.locator('.composer textarea').inputValue(), { timeout: 10_000 }).toMatch(/Terminal output \(.*\):\n```\n[\s\S]*vocs-marker\.txt[\s\S]*\n```/);
      await win.fill('.composer textarea', ''); // leave the composer as we found it

      // A draft starting with ! runs in the session's terminal instead of going to the agent.
      await win.fill('.composer textarea', '!echo bang-ok > bang-marker.txt');
      await win.press('.composer textarea', 'Enter');
      const bang = await waitForFile(path.join(project, 'bang-marker.txt'), 20_000);
      expect(bang.replace(/\0|﻿|�/g, '')).toMatch(/bang-ok/);
      await expect.poll(async () => win.locator('.composer textarea').inputValue(), { timeout: 10_000 }).toBe('');
      expect(await win.locator('.term-tab').count()).toBe(1); // reused the open terminal rather than spawning one

      // Leave visible output in the first shell before reloading; the main-process PTY must
      // reattach its screen, not merely restore the tab metadata.
      const composer = win.locator('.composer textarea');
      const screenText = async (): Promise<string> => {
        await win.click('button[aria-label="Send output to agent"]');
        return composer.inputValue();
      };
      const clearCopiedOutput = async (): Promise<void> => {
        // After a copy, the composer's next-frame caret move can undo fill's select-all before
        // Delete. Verify the draft actually cleared, rather than carrying the copy to another view.
        await expect.poll(async () => {
          await composer.fill('');
          return composer.inputValue();
        }, { timeout: 10_000 }).toBe('');
      };
      await win.locator('.xterm-helper-textarea').focus();
      await win.keyboard.type('echo VOCS_RELOAD_RETAINED');
      await win.keyboard.press('Enter');
      await expect.poll(screenText, { timeout: 20_000 }).toMatch(/(?:^|\n)\s*VOCS_RELOAD_RETAINED\s*(?:\n|$)/);
      await win.fill('.composer textarea', '');

      // A second tab, then a renderer reload: the shells live in main and come back.
      await win.click('.term-new button[aria-label="New terminal"]');
      // The renderer CSP forbids eval, so poll with a locator instead of page.waitForFunction.
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 20_000 }).toBe(2);
      await win.reload();
      await win.waitForSelector('.brand', { timeout: 60_000 });
      await win.click('.panel-tab:has-text("Terminal")');
      await win.waitForSelector('.term-tab', { timeout: 20_000 });
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 20_000 }).toBe(2);
      await win.waitForSelector('.term-view .xterm .xterm-helper-textarea', { timeout: 20_000 });
      // The first tab's pre-reload screen is still present; then prove its PTY accepts a new
      // command after reattachment, with a real filesystem outcome (not an echoed command).
      await win.locator('.term-tab').first().click();
      await expect.poll(screenText, { timeout: 20_000 }).toMatch(/(?:^|\n)\s*VOCS_RELOAD_RETAINED\s*(?:\n|$)/);
      await win.fill('.composer textarea', '');
      await win.locator('.xterm-helper-textarea').focus();
      await win.keyboard.type('echo post-reload-ok > post-reload.txt');
      await win.keyboard.press('Enter');
      expect((await waitForFile(path.join(project, 'post-reload.txt'), 20_000)).replace(/\0|﻿|�/g, '')).toMatch(/post-reload-ok/);

      // Close the other tab with its ×; exit the still-running first shell.
      await win.locator('.term-tab').last().locator('.term-tab-close').click();
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 10_000 }).toBe(1);
      await win.locator('.xterm-helper-textarea').focus();
      await win.keyboard.type('exit');
      await win.keyboard.press('Enter');
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 20_000 }).toBe(0);
      await win.waitForSelector('.term .empty', { timeout: 10_000 });

      // A shell open when the session is archived must not outlive it: archiving parks the session
      // and closes its terminals, so restoring it gets a fresh shell with none of the old screen.
      await win.click('.term-new button[aria-label="New terminal"]');
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 20_000 }).toBe(1);
      await win.waitForSelector('.term-view .xterm .xterm-helper-textarea', { timeout: 20_000 });
      const sessionId = await sessionRow.getAttribute('data-session-id');
      if (!sessionId) throw new Error('The session row has no id');
      const sessionTerminals = () => win.evaluate(
        async (id) => (await window.harness.invoke('terminal:list', undefined)).filter((term) => term.sessionId === id),
        sessionId
      );
      const onlyTerminalId = async () => {
        const terminals = await sessionTerminals();
        expect(terminals).toHaveLength(1);
        return terminals[0].id;
      };
      // IPC returns physical rows: join them so a line wrap cannot hide a marker.
      const mainScreen = (terminalId: string) => win.evaluate(async (id) => (await window.harness.invoke('terminal:screen', { terminalId: id })).lines.join(''), terminalId);
      const archiveTerminalId = await onlyTerminalId();
      const archiveMarker = 'VOCS_ARCHIVE_MARKER';

      // The composer sends to the PTY even while the renderer is attaching; wait for an
      // observable shell response rather than assuming a fixed prompt startup time.
      await composer.fill(`!echo ${archiveMarker} > archive-marker.txt`);
      await composer.press('Enter');
      expect((await waitForFile(path.join(project, 'archive-marker.txt'), 20_000)).replace(/\0|﻿|�/g, '')).toContain(archiveMarker);
      await expect.poll(() => mainScreen(archiveTerminalId), { timeout: 20_000 }).toContain(archiveMarker);
      // “Send output to agent” reads the renderer's own xterm buffer, so it is the screen itself.
      await expect.poll(screenText, { timeout: 20_000 }).toContain(archiveMarker);
      await clearCopiedOutput();

      // Pin/unpin is not a lifecycle action, so an archived session keeps the same leading toggle
      // instead of degrading to a read-only indicator. Archive the session, open the Archived view,
      // and prove the pin round-trips there.
      const activeRow = win.locator('[data-testid="session-row"]').first();
      await activeRow.hover();
      await activeRow.locator('[aria-label="Archive session"]').click();
      await expect.poll(async () => win.locator('[data-testid="session-row"]').count(), { timeout: 20_000 }).toBe(0);
      // Archiving must move the message area off the session that just left the list. It was the
      // only one here, so there is no neighbour to select and the app returns to its empty state
      // rather than keeping the archived session's transcript on screen.
      await win.waitForSelector('.main-empty', { timeout: 20_000 });
      expect(await win.locator('.main-empty').innerText()).toContain('Welcome to Vocs Code');
      expect(await sessionTerminals()).toEqual([]);
      await win.click('[data-testid="sidebar-archived"]');
      const archivedRow = win.locator('[data-testid="session-row"]').first();
      await archivedRow.waitFor({ timeout: 20_000 });
      await archivedRow.hover();
      const archivedPin = archivedRow.getByTestId('session-pin');
      expect(await archivedPin.getAttribute('title'), 'an unpinned archived row offers pin').toBe('Pin to top');
      await archivedPin.click();
      await expect.poll(async () => archivedPin.getAttribute('class'), { timeout: 10_000 }).toContain('is-pinned');
      expect(await archivedPin.getAttribute('title'), 'a pinned archived row offers unpin').toBe('Unpin');
      await archivedPin.click(); // unpin, leaving the app in the state the crash check expects
      await expect.poll(async () => archivedPin.getAttribute('title'), { timeout: 10_000 }).toBe('Pin to top');

      // Restore it and look at its terminal panel: the panel starts a fresh shell, and the screen the
      // archived one had — the marker typed above — is nowhere in it.
      await archivedRow.hover();
      await archivedRow.locator('[aria-label="Restore session"]').click();
      await win.click('[data-testid="sidebar-archived"]'); // pressed again: back to active sessions
      const restoredRow = win.locator('[data-testid="session-row"]').first();
      await restoredRow.waitFor({ timeout: 20_000 });
      expect(await restoredRow.getAttribute('data-session-id')).toBe(sessionId);
      await restoredRow.click();
      await win.click('.panel-tab:has-text("Terminal")');
      await expect.poll(async () => win.locator('.term-tab').count(), { timeout: 20_000 }).toBe(1);
      const freshTerminalId = await onlyTerminalId();
      expect(freshTerminalId).not.toBe(archiveTerminalId);

      // Copy appends to the draft. Start empty and assert against the same populated copy that
      // satisfied the poll, not another click whose insertion may not have arrived yet.
      await clearCopiedOutput();
      let restoredOutput = '';
      await expect.poll(async () => (restoredOutput = await screenText()), { timeout: 20_000 }).toMatch(/^Terminal output \([^\n]*\):\n```\n[\s\S]+\n```/);
      expect(restoredOutput, 'the restored session starts a fresh shell, not the archived screen').not.toContain(archiveMarker);
      const restoredScreen = await mainScreen(freshTerminalId);
      expect(restoredScreen).toMatch(/\S/);
      expect(restoredScreen, 'the new terminal’s main-process screen excludes the archived output').not.toContain(archiveMarker);
      const transcript = await win.evaluate((id) => window.harness.invoke('sessions:transcript', { id }), sessionId);
      expect(JSON.stringify(transcript), 'the terminal marker never became a chat transcript item').not.toContain(archiveMarker);
      await clearCopiedOutput();

      // A killed renderer must not leave a blank window: main logs it and reloads automatically,
      // and the reloaded page paints the app again — without restarting the main process. The
      // Playwright page object for a crashed target stays crashed, so prove recovery through main.
      const electronApp = app;
      const mainPid = await electronApp.evaluate(() => process.pid);
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());
      // A call issued while the old renderer is gone and the reload has not produced a new one never
      // settles — Electron drops it instead of rejecting it — so bound every attempt and let the poll
      // try again. Left unbounded, a single dropped call hangs the test instead of failing it.
      const brandPainted = (): Promise<boolean> =>
        Promise.race([
          electronApp.evaluate(async ({ BrowserWindow }) => {
            const wc = BrowserWindow.getAllWindows()[0]?.webContents;
            if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
            try {
              return (await wc.executeJavaScript("Boolean(document.querySelector('.brand'))")) === true;
            } catch {
              return false;
            }
          }),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000))
        ]);
      await expect.poll(brandPainted, { timeout: 60_000 }).toBe(true);
      expect(await electronApp.evaluate(() => process.pid)).toBe(mainPid);
      expect(mainLog.join('')).toMatch(/ERROR renderer process gone: crashed/);
    } catch (e) {
      await fs.mkdir(shots, { recursive: true });
      await win.screenshot({ path: path.join(shots, 'e2e-fail-terminal.png') }).catch(() => undefined);
      const tail = (arr: string[], n: number) => arr.slice(-n).join('\n');
      console.error(`[e2e terminal] failure\nrenderer console:\n${tail(consoleLines.filter((l) => !l.startsWith('[debug]')), 30)}\nmain log:\n${tail(mainLog.join('').split('\n').filter((l) => !l.includes(' DEBUG ')), 30)}`);
      throw e;
    }
  });
});

/**
 * Forking a worktree session must give the fork a worktree of its own: sharing the source's
 * directory meant archiving the source with its worktree removed deleted the folder the fork was
 * running in. The source is created through the dialog with no prompt, so no harness runs and no
 * API key is needed; the fork is the sidebar's own action, and the worktrees are asserted on disk.
 */
describe.runIf(enabled)('electron e2e: fork a worktree session', () => {
  it('gives the fork its own worktree, so archiving the source with its worktree cannot break it', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-e2e-fork-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# fork project\n');
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-qm', 'init'], { cwd: project });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE' && k !== 'ANTHROPIC_BASE_URL' && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')) env[k] = v;
    env.VOCS_CODE_USER_DATA = userData;

    let forkApp: ElectronApplication | null = null;
    try {
      forkApp = await electron.launch({ executablePath: require('electron') as string, args: [path.join(root, 'out', 'main', 'index.js')], env, timeout: 60_000 });
      const win: Page = await forkApp.firstWindow();
      await win.waitForSelector('.brand', { timeout: 60_000 });
      await expectQuietWindow(forkApp);
      const stored = async (): Promise<SessionMeta[]> => JSON.parse(await fs.readFile(path.join(userData, 'sessions.json'), 'utf8')) as SessionMeta[];
      const present = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);

      // A session isolated in a worktree on the feat/ branch prefix, started from the dialog with no prompt.
      await openNewSession(win);
      await newSessionHarness(win, 'Vocs Code Native (Built-in)').click();
      const isolate = win.locator('.toggle', { hasText: 'Isolate in a git worktree' });
      await isolate.locator('.muted', { hasText: 'new branch in' }).waitFor({ timeout: 15_000 });
      await isolate.click();
      await win.locator('select[aria-label="Branch prefix"]').selectOption('feat');
      await win.click('button:has-text("Start session")');
      await win.waitForSelector('.header', { timeout: 30_000 });

      await expect.poll(async () => (await stored()).length, { timeout: 20_000 }).toBe(1);
      const src = (await stored())[0];
      expect(src.worktreeBranch).toMatch(/^feat\//);
      expect(src.cwd).toContain(path.join('.vocs-code', 'worktrees'));
      expect(await present(src.cwd), 'the source worktree exists on disk').toBe(true);

      // Fork from the sidebar row: the fork gets its own directory and its own branch.
      const srcRow = win.locator(`[data-session-id="${src.id}"]`);
      await srcRow.hover();
      await srcRow.locator('[aria-label="Fork session"]').click();
      await win.locator('.dropdown-menu .menu-item', { hasText: 'Native' }).click();
      await expect.poll(async () => (await stored()).length, { timeout: 20_000 }).toBe(2);

      const fork = (await stored()).find((s) => s.forkedFrom === src.id)!;
      expect(fork.title).toContain('(fork)');
      expect(fork.cwd).not.toBe(src.cwd);
      // The fork keeps its source's branch prefix.
      expect(fork.worktreeBranch).toMatch(/^feat\//);
      expect(fork.worktreeBranch).not.toBe(src.worktreeBranch);
      expect(await present(fork.cwd), 'the fork worktree exists on disk').toBe(true);

      // Archive the source with its worktree removed: its folder goes, the fork's stays.
      const srcRowAgain = win.locator(`[data-session-id="${src.id}"]`);
      await srcRowAgain.hover();
      await srcRowAgain.locator('[aria-label="Archive session"]').click();
      await win.locator('.modal button:has-text("Archive & remove")').click();
      await expect.poll(async () => (await stored()).find((s) => s.id === src.id)?.archived, { timeout: 30_000 }).toBe(true);
      await expect.poll(() => present(src.cwd), { timeout: 20_000 }).toBe(false);
      expect(await present(fork.cwd), 'the fork worktree survives the source worktree removal').toBe(true);

      // The fork is the only row left, still opens, and says it runs in the worktree it created.
      await expect.poll(async () => win.locator('.session-row').count(), { timeout: 20_000 }).toBe(1);
      const forkRow = win.locator(`[data-session-id="${fork.id}"]`);
      await forkRow.click();
      await win.waitForSelector('.header', { timeout: 20_000 });
      expect(await forkRow.locator('.session-worktree').getAttribute('title')).toBe(`Worktree · ${fork.worktreeBranch}`);
    } catch (e) {
      // Capture the live renderer before shutdown destroys the evidence.
      const windows = forkApp?.windows() ?? [];
      await fs.mkdir(shots, { recursive: true });
      await windows[0]?.screenshot({ path: path.join(shots, 'e2e-fail-fork-worktree.png') }).catch(() => undefined);
      throw e;
    } finally {
      await forkApp?.close().catch(() => undefined);
    }
  });
});
