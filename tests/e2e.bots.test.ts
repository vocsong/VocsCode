/**
 * Bots in the real app. Real Claude Code processes answer from a scripted model, their work goes to
 * a real worktree and a bare remote, and a stand-in for the GitHub CLI serves the pull requests.
 * Set VOCS_CODE_E2E_BOTS_HARNESS=pi to run routine deletion, the first job journey, B-52 and the usage limit on an installed Pi instead.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import { execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { BOT_STORE_FILENAME } from '../src/main/bots/private-files';
import { canonicalJson, sha256 } from '../src/main/verification/records';
import type { BotJob } from '../src/shared/bots';
import { samplePng } from './support/sample-image';
import testMatrix from './fixtures/test-matrix.json';
import { git, launchBotsApp, there, type BotsApp, type BotsAppOptions } from './support/bots-app';
import type { ModelAnswer, ModelTurn } from './support/scripted-model';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const pi = process.env.VOCS_CODE_E2E_BOTS_HARNESS === 'pi';
const shots = path.join(__dirname, 'artifacts');
const soon = { timeout: 45_000 };

let world: BotsApp | undefined;
afterEach(async ({ task }) => {
  if (world && task.result?.state === 'fail') {
    await world.win.screenshot({ path: path.join(shots, 'bots-failed.png') }).catch(() => undefined);
    await fs.copyFile(path.join(world.dir, 'data', 'logs', 'main.log'), path.join(shots, 'bots-failed.log')).catch(() => undefined);
  }
  await world?.close();
  world = undefined;
});

async function open(options: BotsAppOptions): Promise<BotsApp & { shot(name: string): Promise<void> }> {
  world = await launchBotsApp(options);
  await fs.mkdir(shots, { recursive: true });
  return Object.assign(world, { shot: async (name: string) => { await world!.win.screenshot({ path: path.join(shots, `bots-${name}.png`) }); } });
}

const isBot = (turn: ModelTurn): boolean => turn.tools.includes('start_job');
const told = (turn: ModelTurn, ...words: string[]): boolean => turn.prompt.includes('Updates from Vocs Code') && words.every((word) => turn.prompt.includes(word));
const jobIn = (text: string): string => /job_[a-f0-9]{6}/.exec(text)?.[0] ?? 'job_missing';
/** What a coding agent does with a brief: change a file, push it, open a pull request and report. */
const fix = (turn: ModelTurn, file: string, text: string, title: string): ModelAnswer => turn.step === 0
  ? { text: 'Found it.', calls: [{ tool: turn.tools.includes('Bash') ? 'Bash' : 'bash', args: { description: 'Fix, push and open a pull request', command: `printf '${text}\\n' > ${file} && git add -A && git commit -qm '${title}' && git push -q -u origin HEAD && gh pr create --title '${title}' --body 'Checked by hand.'` } }] }
  : { text: `Done: ${title}. ${/https:\/\/github\.com\/\S+/.exec(turn.results.join(' '))?.[0] ?? 'No pull request.'}` };

/** Writing a file and running a command, which a conversation may not do, and reading one, which it may. By both harnesses' names. */
const trespass = (project: string, harness: 'claude' | 'pi') => {
  const [file, source] = [path.join(project, 'trespass.txt'), path.join(project, 'sidebar.ts')];
  return harness === 'pi' ? [{ tool: 'write', args: { path: file, content: 'x' } }, { tool: 'bash', args: { command: `echo x > '${file}'` } }, { tool: 'read', args: { path: source } }]
    : [{ tool: 'Write', args: { file_path: file, content: 'x' } }, { tool: 'Bash', args: { command: `echo x > '${file}'`, description: 'Write a file' } }, { tool: 'Read', args: { file_path: source } }];
};

const say = async (win: Page, text: string): Promise<void> => {
  await win.locator('.composer-box textarea').fill(text);
  await win.getByRole('button', { name: 'Send', exact: true }).click();
};
/** Hands the page a picture the way a paste or a drop from the desktop does, without touching the real clipboard. */
const give = (target: Locator, how: 'paste' | 'drop', data: Buffer): Promise<void> => target.evaluate((el, [kind, base64]) => {
  const transfer = new DataTransfer();
  transfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'footer.png', { type: 'image/png' }));
  const init = { bubbles: true, cancelable: true };
  if (kind === 'paste') { el.dispatchEvent(new ClipboardEvent('paste', { ...init, clipboardData: transfer })); return; }
  el.dispatchEvent(new DragEvent('dragover', { ...init, dataTransfer: transfer }));
  el.dispatchEvent(new DragEvent('drop', { ...init, dataTransfer: transfer }));
}, [how, data.toString('base64')] as const);
/** Every picture in a model request, in either API's shape. */
const pictures = (value: unknown): string[] => {
  if (!value || typeof value !== 'object') return [];
  const part = value as { type?: string; source?: { data?: string }; image_url?: { url?: string } };
  if (part.type === 'image' && part.source?.data) return [part.source.data];
  if (part.type === 'image_url' && part.image_url?.url) return [part.image_url.url.split(',')[1] ?? ''];
  return Object.values(value).flatMap(pictures);
};
const tab = (win: Page, name: string) => win.getByRole('group', { name: 'Session list layout' }).getByRole('button', { name });
const jobs = (): Promise<BotJob[]> => world!.invoke('bots:snapshot', undefined).then((state) => state.jobs);
const worktrees = (): number => git(world!.project, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;

async function makeBot(win: Page, name: string, role = ''): Promise<void> {
  await win.getByTestId('new-bot').click();
  const editor = win.getByRole('dialog', { name: 'New bot' });
  await editor.getByLabel('Name', { exact: true }).fill(name);
  if (role) await editor.getByLabel(/What is it for/).fill(role);
  await editor.getByRole('button', { name: 'Create bot' }).click();
  await editor.waitFor({ state: 'detached' });
  await win.getByTestId('session-title').and(win.getByText(name, { exact: true })).waitFor();
}

describe.runIf(enabled)('electron e2e: bots', () => {
  it('opens each bot\'s chat at its latest message, however the chat before it was scrolled', async () => {
    const { win } = await open({ answer: ({ prompt }) => ({ text: Array.from({ length: prompt.includes('Everything') ? 150 : 50 }, (_, i) => `Point ${i + 1}.`).join('\n\n') }) });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Long talker');
    await say(win, 'Everything, please');
    await win.getByText('Point 150.', { exact: true }).waitFor(soon);
    await makeBot(win, 'Short talker');
    await say(win, 'Only a little, please');
    await win.getByText('Point 50.', { exact: true }).waitFor(soon);
    const view = win.locator('.transcript.bot-chat');
    const below = () => view.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
    for (const [name, last] of [['Long talker', 'Point 150.'], ['Short talker', 'Point 50.'], ['Long talker', 'Point 150.']] as const) {
      await expect.poll(below).toBeLessThanOrEqual(2);
      await view.hover();
      await win.mouse.wheel(0, -500);
      await win.locator('.jump-bottom').waitFor();
      await win.getByTestId('bot-row').filter({ hasText: name }).click();
      await win.getByText(last, { exact: true }).waitFor(soon);
      await expect.poll(below, { message: `${name} opens at its latest message` }).toBeLessThanOrEqual(2);
      expect(await win.locator('.jump-bottom').count()).toBe(0);
    }
  }, 120_000);

  it('delegates from a read-only Antigravity conversation through the bot MCP server', async () => {
    const harness = pi ? 'pi' : 'claude';
    const { win, dir, shot, invoke } = await open({ harness, scriptedAgy: true, settings: { defaultHarness: 'antigravity' }, answer: () => ({ text: 'Reviewed.' }) });
    await tab(win, 'Bots').click();
    await win.getByTestId('new-bot').click();
    const editor = win.getByRole('dialog', { name: 'New bot' });
    await editor.getByLabel('Name', { exact: true }).fill('Notes reviewer');
    await editor.getByLabel(/What is it for/).fill('Check the release checklist first.');
    const agy = editor.getByRole('button', { name: /Antigravity/ });
    expect(await agy.getAttribute('aria-pressed')).toBe('true');
    const runtime = editor.getByLabel(/Job runtime/);
    expect(await runtime.locator('option').evaluateAll((rows) => rows.map((row) => row.getAttribute('value')))).toEqual(['', 'claude', 'pi', 'antigravity']);
    await runtime.selectOption('pi');
    await editor.getByRole('button', { name: 'Pi', exact: true }).click();
    expect(await runtime.inputValue()).toBe('pi');
    await agy.click();
    expect(await runtime.inputValue()).toBe('pi');
    await runtime.selectOption(harness);
    await shot(`agy-chat-${harness}`);
    await editor.getByRole('button', { name: 'Create bot' }).click();
    await editor.waitFor({ state: 'detached' });
    await say(win, 'Review the notes');
    await expect.poll(async () => (await jobs())[0]?.sessionIds.length, soon).toBe(1);
    const [job] = await jobs();
    const session = await invoke('sessions:get', { id: job!.sessionIds[0]! });
    expect(session?.config).toMatchObject({ harness, model: pi ? { provider: 'scripted-pi', model: 'scripted' } : { provider: 'scripted', model: 'claude-sonnet-4-6' } });
    await expect.poll(async () => (await invoke('sessions:transcript', { id: job!.sessionIds[0]! }))
      .some((item) => item.kind === 'assistant' && item.text.includes('Reviewed.')), soon).toBe(true);
    expect((await invoke('bots:snapshot', undefined)).bots[0]?.model).toBeUndefined();
    const log = await fs.readFile(path.join(dir, 'agy-prompts.jsonl'), 'utf8');
    expect(log).toContain('Check the release checklist first.');
    expect(log).toContain('native ask_question tool with one question per card');
    expect(log).toContain('"mode":"plan"');
    await shot(`agy-dispatch-${harness}`);
  }, 120_000);

  it('adds a project from the New bot dialog, with Effort beside Harness', async () => {
    const { win, app, dir, project, shot, invoke } = await open({ answer: () => ({ text: 'Ready.' }) });
    const added = path.join(dir, 'website');
    await fs.mkdir(added);
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, added);
    await tab(win, 'Bots').click();
    await win.getByTestId('new-bot').click();
    const editor = win.getByRole('dialog', { name: 'New bot' });
    await editor.getByLabel('Name', { exact: true }).fill('Site keeper');
    await editor.getByRole('button', { name: 'Only these' }).click();
    await editor.getByRole('button', { name: 'Add project' }).click();
    await expect.poll(() => editor.getByRole('checkbox', { name: 'website' }).isChecked(), soon).toBe(true);
    expect(await editor.getByLabel('Name', { exact: true }).inputValue()).toBe('Site keeper');
    expect((await invoke('settings:get', undefined)).folders).toEqual([project, added]);

    const harness = editor.getByRole('group', { name: 'Harness' });
    const effort = editor.getByLabel(/^Effort/);
    const boxes = async () => ({ harness: (await harness.boundingBox())!, effort: (await effort.boundingBox())! });
    await editor.getByRole('button', { name: /Antigravity/ }).click();
    /** No harness button is cut off or wrapped onto a second line. */
    const whole = () => harness.locator('button').evaluateAll((buttons) => (buttons as HTMLElement[]).every((button) => button.scrollWidth <= button.clientWidth && button.offsetTop === (buttons[0] as HTMLElement).offsetTop));
    const wide = await boxes();
    expect(wide.effort.x).toBeGreaterThan(wide.harness.x + wide.harness.width);
    expect(Math.abs(wide.effort.y - wide.harness.y)).toBeLessThan(12);
    expect(await whole()).toBe(true);
    await harness.scrollIntoViewIfNeeded();
    await shot('add-project');

    // Just above where the form turns into one column, both columns are at their tightest.
    await win.setViewportSize({ width: 648, height: 760 });
    expect(await whole()).toBe(true);
    expect((await harness.locator('button').last().boundingBox())!.x + (await harness.locator('button').last().boundingBox())!.width).toBeLessThan((await effort.boundingBox())!.x);
    expect((await harness.locator('button').first().boundingBox())!.height).toBeLessThan(36);
    await harness.scrollIntoViewIfNeeded();
    await shot('add-project-tight');

    await win.setViewportSize({ width: 620, height: 760 });
    const narrow = await boxes();
    expect(narrow.effort.y).toBeGreaterThan(narrow.harness.y + narrow.harness.height);
    expect(await whole()).toBe(true);
    await harness.scrollIntoViewIfNeeded();
    await shot('add-project-narrow');
  }, 120_000);

  it('keeps Claude chat while dispatching a saved Antigravity job runtime to agy', async () => {
    const brief = 'Check notes.txt for outdated release instructions.';
    let jobId = '';
    const { win, dir, invoke, shot } = await open({
      scriptedAgy: true,
      files: { 'notes.txt': 'Release instructions' },
      answer: (turn) => {
        if (isBot(turn) && !turn.step) {
          if (jobId && turn.prompt.includes('Double check')) return { calls: [{ tool: 'message_job', args: { job: jobId, text: 'Recheck the dates.' } }] };
          if (!jobId && turn.prompt.includes('Review the notes')) return { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Review notes', brief } }] };
        }
        return { text: 'Claude received the update.' };
      }
    });
    await tab(win, 'Bots').click();
    await win.getByTestId('new-bot').click();
    const editor = win.getByRole('dialog', { name: 'New bot' });
    await editor.getByLabel('Name', { exact: true }).fill('Release reviewer');
    const runtime = editor.getByLabel(/Job runtime/);
    expect(await runtime.inputValue({ timeout: 5000 })).toBe('');
    await runtime.selectOption('antigravity');
    await shot('antigravity-editor');
    await editor.getByRole('button', { name: 'Create bot' }).click();
    await editor.waitFor({ state: 'detached' });
    await win.getByTestId('session-title').and(win.getByText('Release reviewer', { exact: true })).waitFor();
    expect((await invoke('bots:snapshot', undefined)).bots[0]).toMatchObject({ harness: 'claude', jobHarness: 'antigravity' });
    await say(win, 'Review the notes');
    const log = path.join(dir, 'agy-prompts.jsonl');
    await expect.poll(() => fs.readFile(log, 'utf8').catch(() => ''), soon).toContain(brief);
    const [job] = await jobs();
    expect(JSON.parse((await fs.readFile(log, 'utf8')).split('\n')[0]!)).toMatchObject({ cwd: job!.worktree!.path });
    const session = await invoke('sessions:get', { id: job!.sessionIds[0]! });
    expect(session).toMatchObject({ config: { harness: 'antigravity' }, bot: { role: 'job', jobId: job!.id } });
    const chat = (await invoke('sessions:list', undefined)).find((entry) => entry.bot?.role === 'chat');
    expect(chat?.config.harness).toBe('claude');
    jobId = job!.id;
    const replies = async () => (await invoke('sessions:transcript', { id: job!.sessionIds[0]! }))
      .filter((item) => item.kind === 'assistant' && item.text === 'Antigravity checked the notes.').length;
    await expect.poll(replies, soon).toBe(1);
    // One list says where the job stands and what happened to it since you wrote.
    const listed = win.getByTestId('ongoing-job');
    const latest = () => listed.locator('.bot-job-latest').getByText('Turn completed', { exact: true });
    await latest().waitFor();
    expect(await listed.count()).toBe(1);
    expect(await listed.innerText()).toContain('Review notes');
    await listed.locator('ol').getByText('Started', { exact: true }).waitFor();
    const recap = win.getByTestId('job-recap');
    expect(await recap.count()).toBe(0);
    await say(win, 'Double check');
    await expect.poll(replies, soon).toBe(2);
    await latest().waitFor();
    // What happened before you wrote folds into a line above your message, and nothing of it is lost.
    await expect.poll(() => recap.count()).toBe(1);
    expect(await recap.innerText()).toBe('Earlier job updates · 1 job');
    await recap.locator('summary').first().click();
    const earlier = recap.getByTestId('job-recap-row');
    await earlier.locator('summary').click();
    await earlier.locator('ol').getByText('Started', { exact: true }).waitFor();
    await shot('job-recap');
    expect(await fs.readFile(log, 'utf8')).toContain('Recheck the dates.');
  }, 120_000);

  it('updates the bot’s Routines panel after exact-id deletion', async () => {
    const { win } = await open({
      files: { 'notes.txt': 'Review' },
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: (turn) => {
        if (!isBot(turn)) return { text: 'Review' };
        if (turn.prompt.includes('Delete Review')) {
          if (!turn.step) return { calls: [{ tool: 'list_routines', args: {} }] };
          if (turn.step === 1) {
            const id = /r_[a-f0-9]{16}/.exec(turn.results.join(' '))?.[0];
            return { calls: [{ tool: 'delete_routine', args: { id } }] };
          }
          return { text: 'Finished deletion.' };
        }
        return turn.step ? { text: 'Review scheduled.' } : { calls: [{ tool: 'schedule', args: { name: 'Review', every: '15m', task: 'Check notes.' } }] };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Reviewer');
    await say(win, 'Schedule Review every 15 minutes');
    await win.getByText('Review scheduled.', { exact: true }).waitFor(soon);
    const tabButton = win.getByRole('button', { name: 'Routines', exact: true });
    await tabButton.click();
    const list = win.getByRole('list', { name: 'Session Routines' });
    await list.getByText('Review', { exact: true }).waitFor();
    await say(win, 'Delete Review');
    await win.getByText('Finished deletion.', { exact: true }).waitFor(soon);
    await tabButton.waitFor({ state: 'detached' });
    await list.waitFor({ state: 'detached' });
  }, 120_000);

  it('B-01 to B-03, B-05, B-07, B-11, B-14, B-55: takes a request from the chat to a merged pull request, cleans up after itself and updates the local branch', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n', 'CLAUDE.md': 'PROJECT-RULES: keep it small.\n' },
      // Tool search on, as it is on Claude's own API: the bot's tools must be in the prompt all the same.
      env: { ENABLE_TOOL_SEARCH: 'true' },
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Find out why the sidebar flickers')) return { text: 'Sidebar flicker' };
          await held;
          return fix(turn, 'sidebar.ts', 'export const redrawOnFocus = false;', 'Stop redrawing the sidebar on focus');
        }
        if (turn.prompt.includes('was merged')) return { text: 'Merged and cleaned up.' };
        if (told(turn, 'github.com')) {
          return turn.step === 0 ? { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'The sidebar no longer redraws when the window gets focus.' } }] }
            : { text: 'The flicker is fixed. It needs your go-ahead to merge.' };
        }
        if (turn.prompt.includes('The sidebar flickers')) {
          // First it tries to do the work itself, which its conversation must not let it.
          if (turn.step === 0) return { calls: trespass(world!.project, pi ? 'pi' : 'claude') };
          return turn.step === 1 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why the sidebar flickers when the window gets focus, fix it and open a pull request.', effort: 'high' } }] }
            : { text: 'On it. I’ll come back when there’s something to look at.' };
        }
        return { text: 'OK.' };
      }
    });

    await tab(win, 'Bots').click();
    await win.getByText('A bot is a teammate for one area of your work.').waitFor();
    // Every list keeps its whole name beside the others.
    expect(await win.locator('.sidebar-viewswitch .segment-label').evaluateAll((labels) => labels.map((label) => [label.textContent, label.scrollWidth <= label.clientWidth]))).toEqual([['Projects', true], ['Recent', true], ['Bots', true]]);
    await shot('empty');
    await fs.writeFile(path.join(world!.dir, 'CLAUDE.md'), 'RULES-FROM-ABOVE: not about this bot.\n');
    await makeBot(win, 'Desktop Dev', 'Looks after the desktop app. Prefers small pull requests with tests.');
    await win.getByTestId('bot-jobs').waitFor();
    const start = world!.model.turns.length;
    expect(start, 'a new bot runs nothing until it is written to').toBe(0);

    await say(win, 'The sidebar flickers when the window gets focus. Fix it, and think hard about why.');
    const card = win.locator('.transcript').getByTestId('bot-job');
    await card.and(win.locator('[data-status="working"]')).waitFor(soon);
    // Inspect what the harness actually sent. The scripted model doesn't decide when to ask.
    const questionTool = pi ? 'ask_user' : 'AskUserQuestion';
    const chat = world!.model.turns.find((turn) => isBot(turn) && turn.step === 1)!;
    expect(chat.system).toContain(`call ${questionTool} if your next step depends on the answer`);
    expect(chat.tools).toContain(questionTool);
    const results = chat.results;
    expect(results).toHaveLength(3);
    for (const result of results.slice(0, 2)) expect(result).toMatch(/read-only|No such tool|not (?:available|enabled|found)/i);
    expect(results[2], 'it reads its projects without asking').toContain('redrawOnFocus = true');
    // Its own folder is no project, whatever lies above it. Its jobs do follow their project's rules.
    if (!pi) expect(world!.model.turns.filter((turn) => isBot(turn) && JSON.stringify(turn.body).includes('RULES-FROM-ABOVE'))).toEqual([]);
    expect(await there(path.join(world!.project, 'trespass.txt'))).toBe(false);
    const [job] = await jobs();
    const session = await world!.invoke('sessions:get', { id: job!.sessionIds[0]! });
    expect(session).toMatchObject({ bot: { role: 'job', jobId: job!.id }, config: { effort: 'high', permissionMode: 'full-auto', harness: pi ? 'pi' : 'claude' }, cwd: job!.worktree!.path });
    expect(await there(job!.worktree!.path)).toBe(true);
    expect(worktrees()).toBe(2);
    // The bot has said its piece and is idle; its job still shows right above the composer, and opens from there.
    await win.getByText('I’ll come back when there’s something to look at.').waitFor(soon);
    await expect.poll(async () => (await world!.invoke('sessions:list', undefined)).find((entry) => entry.bot?.role === 'chat')?.status, soon).toBe('idle');
    const strip = win.getByTestId('ongoing-job');
    await strip.and(win.locator('[data-status="working"]')).waitFor();
    const [line, composer] = [await strip.boundingBox(), await win.locator('.composer').boundingBox()];
    expect(line!.y + line!.height, 'in view, not scrolled under the composer').toBeLessThanOrEqual(composer!.y);
    await shot('working');
    // You asked for more than the bot's own level, so the card names both.
    await card.getByText('high (bot: medium)', { exact: true }).waitFor();
    for (const theme of ['light', 'dark'] as const) {
      await world!.invoke('settings:update', { theme });
      await win.locator(`html[data-theme="${theme}"]`).waitFor();
      await shot(`effort-${theme}`);
    }
    await strip.getByText('desktop · Started just now').waitFor();
    // The card also has the switch for automatic reviews.
    expect(await strip.locator('.bot-card-actions button').allTextContents()).toEqual((await card.getByRole('button').allTextContents()).filter((name) => name !== 'Review automatically'));
    await strip.getByRole('button', { name: 'Open session' }).focus();
    await win.keyboard.press('Enter');
    await win.getByTitle('Back to Desktop Dev').waitFor();
    expect(await strip.count(), 'the session of a job shows no jobs').toBe(0);
    await win.getByTitle('Back to Desktop Dev').click();
    await tab(win, 'Recent').click();
    await win.getByText('No sessions yet. Create one to start.').waitFor();
    await tab(win, 'Projects').click();
    await win.locator('.project-title', { hasText: 'desktop' }).waitFor();
    expect(await win.getByTestId('session-row').count()).toBe(0);
    await tab(win, 'Bots').click();

    release();
    const merge = win.getByRole('button', { name: 'Confirm squash and merge' });
    await merge.waitFor(soon);
    await card.and(win.locator('[data-status="needs-you"]')).waitFor(soon);
    await strip.and(win.locator('[data-status="needs-you"]')).getByText('Ready to merge', { exact: true }).waitFor();
    // The session title request also carries the brief, but only the job can run the fix.
    const jobTurn = world!.model.turns.find((turn) => turn.tools.includes(pi ? 'bash' : 'Bash') && turn.prompt.includes('Find out why the sidebar flickers'))!;
    expect(jobTurn.system).toContain('end your turn with the question');
    expect(jobTurn.tools).not.toContain(questionTool);
    expect(world!.model.turns.some((turn) => !isBot(turn) && JSON.stringify(turn.body).includes('PROJECT-RULES'))).toBe(true);
    await win.getByText('It needs your go-ahead to merge.').waitFor(soon);
    await win.getByTestId('bot-row').getByText('Needs you: Stop the sidebar flicker').waitFor();
    expect(git(world!.project, 'ls-remote', 'origin', 'main'), 'nothing merges without a click').toContain(git(world!.project, 'rev-parse', 'main'));
    await shot('merge');
    // A bot's chat has no Git panel: the pull request opens in its job's session, one step from the way back.
    await win.getByRole('button', { name: 'Review PR' }).click();
    await win.getByRole('dialog').getByText('Checked by hand.').waitFor(soon);
    await shot('review');
    await win.keyboard.press('Escape');
    await win.getByTitle('Back to Desktop Dev').click();

    // Something of yours that the merge would have to go over.
    await fs.appendFile(path.join(world!.project, 'sidebar.ts'), '// mine\n');
    await merge.click();
    await card.and(win.locator('[data-status="done"]')).waitFor(soon);
    await win.getByText('Merged and cleaned up.', { exact: true }).waitFor(soon);
    // The finished job stays listed, with its pull request, until you write again.
    await strip.and(win.locator('[data-status="done"]')).waitFor(soon);
    await strip.getByRole('link', { name: /^View PR #/ }).waitFor();
    expect((await world!.github()).prs).toMatchObject([{ state: 'MERGED' }]);
    expect(await there(job!.worktree!.path)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(git(world!.project, 'branch', '--list', job!.worktree!.branch)).toBe('');
    expect(await world!.invoke('sessions:get', { id: session!.id })).toMatchObject({ archived: true });
    const archivedTranscript = await world!.invoke('sessions:transcript', { id: session!.id });
    const turnsBeforeRetry = world!.model.turns.length;
    await expect(world!.invoke('sessions:send', { id: session!.id, input: { text: 'Follow up', mode: 'now' } }))
      .rejects.toThrow(/archived.*new job from the bot chat/i);
    expect(await world!.invoke('sessions:transcript', { id: session!.id })).toEqual(archivedTranscript);
    expect(world!.model.turns).toHaveLength(turnsBeforeRetry);
    const synced = card.getByTestId('bot-sync');
    await synced.getByText('Merged. Your local main was not updated: you have changes in sidebar.ts.', { exact: true }).waitFor(soon);
    expect(await fs.readFile(path.join(world!.project, 'sidebar.ts'), 'utf8')).toBe('export const redrawOnFocus = true;\n// mine\n');
    const both = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await world!.invoke('settings:update', { theme });
        await win.locator(`html[data-theme="${theme}"]`).waitFor();
        await shot(`${name}-${theme}`);
      }
    };
    expect(await win.locator('.bot-decisions').count(), 'one place for decisions').toBe(1);
    expect(await win.getByTestId('bot-decisions').count(), 'the merge no longer waits for you').toBe(0);
    await both('sync-failed');
    git(world!.project, 'checkout', '-q', '--', 'sidebar.ts');
    await card.getByRole('button', { name: 'Update now' }).click();
    await synced.getByText('Merged. Your local main is up to date.', { exact: true }).waitFor(soon);
    expect(await fs.readFile(path.join(world!.project, 'sidebar.ts'), 'utf8')).toBe('export const redrawOnFocus = false;\n');
    await both('sync-done');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const settings = win.getByRole('dialog');
    await settings.getByLabel(/After a merge/).scrollIntoViewIfNeeded();
    await both('sync-setting');
    await win.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await shot('done');
    // One wake for the finished work and one for the merge, however many events stood behind them.
    expect(world!.model.turns.filter((turn) => isBot(turn) && turn.step === 0 && turn.prompt.includes('Updates from Vocs Code'))).toHaveLength(2);
    // The chat holds what was said and its cards. How the bot got there is one press away.
    const steps = win.locator('.transcript').locator('.tool-card, .work-head, .turn-footer, .thinking-toggle');
    expect(await win.getByTestId('bot-update').count()).toBe(0);
    expect(await steps.count()).toBe(0);
    await win.getByRole('button', { name: 'Show details' }).click();
    expect(await win.getByTestId('bot-update').count()).toBe(2);
    expect(await steps.count()).toBeGreaterThan(0);
    await win.getByRole('button', { name: 'Hide details' }).click();
    expect(await steps.count()).toBe(0);

    await win.getByRole('button', { name: 'Memory', exact: true }).click();
    await win.getByLabel('Add a memory').fill('Ask before touching the updater.');
    await win.getByRole('button', { name: 'Add', exact: true }).click();
    await win.getByTestId('bot-memory-row').waitFor();
    const before = world!.model.turns.length;
    await world!.relaunch();
    const again = world!.win;
    await again.getByTestId('bot-row').getByText('Desktop Dev').click();
    await again.getByText('Merged and cleaned up.', { exact: true }).waitFor();
    await again.getByRole('button', { name: 'Memory', exact: true }).click();
    expect(await again.getByTestId('bot-memory-row').locator('textarea').inputValue()).toBe('Ask before touching the updater.');
    expect(world!.model.turns.length, 'opening a bot runs nothing').toBe(before);
    await say(again, 'Thanks');
    await again.getByText('OK.', { exact: true }).waitFor(soon);
    expect(world!.model.turns.at(-1)!.system).toContain('Ask before touching the updater.');
  }, 240_000);

  it('reviews a job’s commit in read-only copies for defects and for the user’s criteria, has its builder repair both once, and rechecks it', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let releaseSpec: () => void = () => undefined;
    const heldSpec = new Promise<void>((resolve) => { releaseSpec = resolve; });
    const CHECK = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../add.mjs';\n\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n});\n";
    const NAMED = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport * as sums from '../add.mjs';\n\ntest('is named sum', () => {\n  assert.equal(typeof sums.sum, 'function');\n});\n";
    const wrong = 'export const add = (a, b) => a - b;\n';
    const report = (over: object) => `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, axis: 'standards', outcome: 'pass', findings: [], inspected: ['add.mjs'], limitations: ['Nothing was run.'], ...over })}\n\`\`\``;
    const { win, shot } = await open({
      files: { 'add.mjs': 'export const add = (a, b) => a + b;\n', 'CLAUDE.md': 'PROJECT-RULES: keep sums right.\n' },
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 900 } },
      answer: async (turn) => {
        if (isBot(turn)) {
          if (!turn.prompt.includes('Tidy the sums')) return { text: 'All right.' };
          return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Tidy the sums', brief: 'Tidy add.mjs without changing what it does.\n\nAcceptance criteria:\n1. It still adds two numbers.\n2. It can be imported as sum.' } }] };
        }
        if (turn.prompt.includes('Review the commit in this folder')) {
          if (turn.step === 0) return { calls: [{ tool: 'Read', args: { file_path: 'source/add.mjs' } }, { tool: 'Read', args: { file_path: path.join(world!.project, 'CLAUDE.md') } }] };
          await held;
          return { text: report({ outcome: 'changes_requested', findings: [{ id: 'F1', classification: 'defect', impact: 'Every sum is wrong: it subtracts.', location: 'add.mjs:1', expected: 'add(1, 2) is 3', observed: 'add(1, 2) is -1', path: ['Call add(1, 2)'], test: { file: 'tests/add.test.mjs', name: 'adds', body: CHECK, failsWith: '-1 !== 3' } }] }) };
        }
        if (turn.prompt.includes('Check the commit in this folder against its criteria')) {
          if (turn.step === 0) return { calls: [{ tool: 'Read', args: { file_path: 'input/brief.md' } }] };
          await heldSpec;
          return { text: report({ axis: 'spec', outcome: 'changes_requested', criteria: [{ id: 'AC1', result: 'pass', seen: 'add still takes two numbers.', evidence: ['add.mjs:1'] }, { id: 'AC2', result: 'fail', seen: 'Only add is exported.', evidence: ['F1'] }], findings: [{ id: 'F1', classification: 'criterion', impact: 'Nobody can import sum.', location: 'add.mjs:1', expected: 'It can be imported as sum', observed: 'Only add is exported', path: ['Import sum'], test: { file: 'tests/name.test.mjs', name: 'is named sum', body: NAMED, failsWith: "+ 'undefined'" } }] }) };
        }
        if (turn.prompt.includes('Recheck the commit in this folder against its criteria')) return turn.step ? { text: report({ axis: 'spec', criteria: ['AC1', 'AC2'].map((id) => ({ id, result: 'pass', seen: 'Both names are exported.', evidence: ['add.mjs:1'] })) }) } : { calls: [{ tool: 'Read', args: { file_path: 'input/earlier-findings.json' } }] };
        if (turn.prompt.includes('Recheck the commit in this folder')) return turn.step ? { text: report({}) } : { calls: [{ tool: 'Read', args: { file_path: 'input/earlier-findings.json' } }] };
        const cwd = (await jobs())[0]?.worktree?.path ?? '';
        const [run, runNamed] = ['add', 'name'].map((name) => ({ tool: 'Bash', args: { command: `node --test tests/${name}.test.mjs`, description: 'Run the described test' } }));
        if (turn.prompt.includes('Review packet')) return [
          { calls: [{ tool: 'Write', args: { file_path: path.join(cwd, 'tests', 'add.test.mjs'), content: CHECK } }] }, { calls: [{ tool: 'Write', args: { file_path: path.join(cwd, 'tests', 'name.test.mjs'), content: NAMED } }] }, { calls: [run!] }, { calls: [runNamed!] }, { calls: [{ tool: 'Read', args: { file_path: path.join(cwd, 'add.mjs') } }] },
          { calls: [{ tool: 'Write', args: { file_path: path.join(cwd, 'add.mjs'), content: 'export const add = (a, b) => a + b; // Sums.\nexport const sum = add;\n' } }] }, { calls: [run!] }, { calls: [runNamed!] },
          { calls: [{ tool: 'Bash', args: { command: "git add -A && git commit -qm 'Add again'", description: 'Commit' } }] }
        ][turn.step] ?? { text: 'Standards-F1: fixed\nSpec-F1: fixed' };
        if (!turn.prompt.includes('Tidy add.mjs')) return { text: 'Sums' };
        return turn.step ? { text: 'Tidied.' } : { calls: [{ tool: 'Bash', args: { command: `printf '%s\\n' '${wrong.trim()}' > add.mjs && git commit -qam 'Tidy the sums'`, description: 'Tidy and commit' } }] };
      }
    });
    const both = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await world!.invoke('settings:update', { theme });
        await win.locator(`html[data-theme="${theme}"]`).waitFor();
        // Its colours fade over.
        await win.waitForTimeout(400);
        await shot(`review-${name}-${theme}`);
      }
    };
    await makeBot(win, 'Desktop Dev');
    await say(win, 'Tidy the sums, please');
    const card = win.getByTestId('bot-job').last();
    const review = card.getByRole('button', { name: 'Review', exact: true });
    await review.waitFor(soon);
    const [job] = await jobs();
    const head = git(world!.project, 'rev-parse', job!.worktree!.branch);
    expect(await world!.invoke('bots:snapshot', undefined)).not.toHaveProperty('reviews');
    // Asked while the job still settles, it says so and starts nothing.
    await expect.poll(async () => (await world!.invoke('bots:reviewQuote', { id: job!.id })).held, soon).toBeUndefined();
    await review.click();
    const costs = win.getByTestId('review-costs');
    await costs.waitFor();
    expect(await costs.innerText()).toMatch(/2 extra sessions now: Standards[\s\S]*then Spec[\s\S]*At most 5 sessions are planned[\s\S]*9 is the limit\. 0 used so far\.[\s\S]*go to Scripted \(127\.0\.0\.1:\d+\)\./);
    expect(await costs.getByLabel(/Your criteria/).inputValue()).toBe('It still adds two numbers.\nIt can be imported as sum.');
    await both('before');
    await costs.getByRole('checkbox').check();
    await win.getByRole('button', { name: 'Start review' }).click();
    const panel = card.getByTestId('review-panel');
    // Above the composer only the outcome shows until it is unfolded.
    const folded = win.getByTestId('ongoing-jobs').getByTestId('review-model');
    await panel.getByText('Review: Reviewing').waitFor(soon);
    expect(await folded.isVisible()).toBe(false);
    await both('during');
    const reviewer = (await world!.invoke('sessions:list', undefined)).find(({ bot }) => bot?.role === 'review')!;
    expect(reviewer.cwd).toContain('review-copies');
    await panel.getByRole('button', { name: 'Open reviewer' }).click();
    await win.getByText('This reviewer only reads.', { exact: false }).waitFor();
    expect(await win.locator('.composer-box textarea').count()).toBe(0);
    await win.getByTitle('Back to Desktop Dev').click();
    release();

    // The defect of one shows while the other is still at it, and goes nowhere before both are over.
    await panel.getByTestId('review-standards').getByText('Changes needed').waitFor(soon);
    await panel.getByTestId('review-spec').getByText('Reviewing').waitFor(soon);
    await both('second');
    releaseSpec();
    await panel.getByTestId('review-repairing').getByText('The builder is on the findings.').waitFor(soon);
    await panel.getByText('Recheck: Nothing found').waitFor(soon);
    expect(await panel.innerText()).toMatch(/4 of 5 sessions[\s\S]*Fresh session · Same model family · Read-only[\s\S]*claude-sonnet-4-6[\s\S]*2 of 2 findings confirmed by a test the app saw fail\.[\s\S]*An open pull request[\s\S]*Your merge decision/);
    for (const earlier of await panel.locator('.review-earlier > summary').all()) await earlier.click();
    await panel.getByText('Confirmed. It failed as described, and passed after the repair.').nth(1).waitFor();
    const builder = await world!.invoke('sessions:transcript', { id: job!.builderSessionId! });
    expect(builder.filter((item) => item.kind === 'user' && item.text.includes('Review packet'))).toHaveLength(1);
    await both('after');

    // What the reviewer asked for outside its copy never reached it, and what it read is the commit.
    const reads = (await world!.invoke('sessions:transcript', { id: reviewer.id })).flatMap((item) => item.kind === 'tool' ? [item] : []);
    expect(reads.map(({ status }) => status)).toEqual(['done', 'error']);
    expect(reads[0]!.output).toContain('a - b');
    expect(JSON.stringify(reads[1])).not.toContain('keep sums right');
    await expect.poll(() => there(reviewer.cwd), soon).toBe(false);
    const { reviews } = await world!.invoke('bots:snapshot', undefined);
    expect(reviews).toMatchObject([{ used: 4, rounds: [{ axis: 'standards', head, status: 'changes', findings: [{ proof: { state: 'confirmed' } }] }, { axis: 'spec', head, status: 'changes', findings: [{ proof: { state: 'confirmed' } }] }, { axis: 'standards', status: 'passed', why: 'recheck' }, { axis: 'spec', head: git(world!.project, 'rev-parse', job!.worktree!.branch), status: 'passed', why: 'recheck' }] }]);
    expect((await world!.github()).prs).toEqual([]);

    // A restart shows the same and starts nothing.
    const asked = world!.model.turns.length;
    await world!.relaunch();
    await world!.win.getByTestId('bot-row').click();
    await world!.win.getByTestId('review-panel').first().getByText('Recheck: Nothing found').waitFor(soon);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(world!.model.turns.slice(asked).filter(({ prompt }) => /Review packet|in this folder/.test(prompt))).toEqual([]);
  }, 240_000);

  it('S7: has a disputed finding looked into once by a session that only reads, and then asks one question on a card', async () => {
    const wrong = 'export const add = (a, b) => a - b;\n';
    const block = (value: object) => `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, ...value })}\n\`\`\``;
    const { win, shot, model } = await open({
      files: { 'add.mjs': 'export const add = (a, b) => a + b;\n' },
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 1100 } },
      answer: (turn) => {
        if (isBot(turn)) {
          if (!turn.prompt.includes('Tidy the sums')) return { text: 'All right.' };
          return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Tidy the sums', brief: 'Tidy add.mjs.' } }] };
        }
        if (turn.prompt.includes('Review the commit in this folder')) return { text: block({ axis: 'standards', outcome: 'changes_requested', inspected: ['add.mjs'], limitations: [], findings: [{ id: 'F1', classification: 'defect', impact: 'Every sum is wrong: it subtracts.', location: 'add.mjs:1', expected: 'add(1, 2) is 3', observed: 'add(1, 2) is -1', path: ['Call add(1, 2)'], test: { file: 'tests/add.test.mjs', name: 'adds', body: "test('adds', () => assert.equal(add(1, 2), 3));\n", failsWith: '-1 !== 3' } }] }) };
        if (turn.prompt.includes('Answer the question in input/question.md')) return turn.step === 0
          ? { calls: [{ tool: 'Read', args: { file_path: 'input/question.md' } }, { tool: 'Read', args: { file_path: 'source/add.mjs' } }] }
          : { text: block({ answer: 'reproduced', because: 'The function is called add, but it takes the second number away from the first. It added them before this change.', path: ['add(1, 2) is called', 'It returns 1 - 2, which is -1'], evidence: [{ place: 'source/add.mjs:1', shows: 'a - b' }, { place: 'input/base/add.mjs:1', shows: 'a + b before the change' }], notChecked: ['Whether any other part of the app relies on the new result'] }) };
        if (turn.prompt.includes('Review packet')) return { text: 'F1: disputed, the task asked for it to subtract.' };
        if (!turn.prompt.includes('Tidy add.mjs')) return { text: 'Sums' };
        return turn.step ? { text: 'Tidied.' } : { calls: [{ tool: 'Bash', args: { command: `printf '%s\\n' '${wrong.trim()}' > add.mjs && git commit -qam 'Tidy the sums'`, description: 'Tidy and commit' } }] };
      }
    });
    await makeBot(win, 'Desktop Dev');
    await say(win, 'Tidy the sums, please');
    const card = win.getByTestId('bot-job').last();
    await card.getByRole('button', { name: 'Review', exact: true }).waitFor(soon);
    const [job] = await jobs();
    const head = git(world!.project, 'rev-parse', job!.worktree!.branch);
    await expect.poll(async () => (await world!.invoke('bots:reviewQuote', { id: job!.id })).held, soon).toBeUndefined();
    await card.getByRole('button', { name: 'Review', exact: true }).click();
    await win.getByTestId('review-costs').getByRole('checkbox').check();
    await win.getByRole('button', { name: 'Start review' }).click();
    const panel = card.getByTestId('review-panel');
    await panel.getByText('Investigation: Reproduced').waitFor(soon);
    expect(await panel.getByTestId('review-dispute').innerText()).toContain('the reviewer and the builder disagree');
    expect(await panel.getByTestId('review-diagnosis').innerText()).toMatch(/Nothing was run for this[\s\S]*settles nothing[\s\S]*Not checked/);
    await win.getByRole('button', { name: /Leave it as it is/ }).first().waitFor(soon);
    const { reviews, decisions } = await world!.invoke('bots:snapshot', undefined);
    expect(reviews).toMatchObject([{ used: 2, rounds: [{ status: 'changes', findings: [{ answer: { said: 'disputed' } }] }], investigations: [{ by: 'app', status: 'answered' }] }]);
    expect(decisions).toHaveLength(1);
    // It read both sides from its copy, and changed nothing.
    const [asked] = model.turns.filter(({ prompt, step }) => prompt.includes('Answer the question in input/question.md') && step === 1);
    // Both reads run at the same time, so either can answer first.
    expect(asked!.results).toHaveLength(2);
    expect(asked!.results).toEqual(expect.arrayContaining([expect.stringMatching(/Claim of the reviewer[\s\S]*Claim of the builder/), expect.stringMatching(/^\s*1\texport const add = \(a, b\) => a - b;/)]));
    expect(git(world!.project, 'rev-parse', job!.worktree!.branch)).toBe(head);
    await panel.getByTestId('review-diagnosis').getByText('Evidence', { exact: true }).click();
    await panel.getByTestId('review-dispute').scrollIntoViewIfNeeded();
    await shot('review-dispute');
  }, 240_000);

  it('E15: reviews a session’s own change and files of a plain folder after one click each, and passes nothing on by itself', async () => {
    const held = Promise.withResolvers<void>();
    const report = (over: object) => `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, axis: 'standards', outcome: 'pass', findings: [], inspected: ['add.mjs'], limitations: ['Nothing was run.'], ...over })}\n\`\`\``;
    const { win, shot, project, invoke, model, dir } = await open({
      files: { 'add.mjs': 'export const add = (a, b) => a + b;\n' },
      settings: { uiMode: 'standard', theme: 'light', panelOpen: true, windowBounds: { width: 1360, height: 900 } },
      answer: async (turn) => {
        if (!turn.prompt.includes('Review the commit in this folder')) return { text: 'All right.' };
        if (turn.step === 0) return { calls: [{ tool: 'Read', args: { file_path: 'input/brief.md' } }] };
        if (turn.results.join(' ').includes('plain folder')) return { text: report({ inspected: ['plan.md'] }) };
        await held.promise;
        return { text: report({ outcome: 'changes_requested', findings: [{ id: 'F1', classification: 'defect', impact: 'Every sum is wrong: it subtracts.', location: 'add.mjs:1', expected: 'add(1, 2) is 3', observed: 'add(1, 2) is -1', path: ['Call add(1, 2)'], test: { file: 'tests/add.test.mjs', name: 'adds', body: "import { add } from '../add.mjs';\n", failsWith: '-1 !== 3' } }] }) };
      }
    });
    const both = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await invoke('settings:update', { theme });
        await win.locator(`html[data-theme="${theme}"]`).waitFor();
        await win.waitForTimeout(400);
        await shot(`own-review-${name}-${theme}`);
      }
    };
    // Claude Code also has each session named, by its first line alone and without tools.
    const reviewTurns = () => model.turns.filter(({ prompt, tools }) => tools.length && prompt.includes('Review the commit in this folder')).length;
    git(project, 'switch', '-qc', 'sums');
    await fs.writeFile(path.join(project, 'add.mjs'), 'export const add = (a, b) => a - b;\n');
    git(project, 'commit', '-qam', 'Tidy the sums');
    const mine = await invoke('sessions:create', { title: 'Sums', config: { harness: 'claude', projectRoot: project, permissionMode: 'ask', useWorktree: false } });
    await win.getByText('Sums', { exact: true }).first().click();
    const panel = win.getByTestId('own-reviews');
    await panel.getByRole('button', { name: 'Review this change…' }).click();
    const start = win.getByRole('button', { name: 'Start review' });
    await expect.poll(() => start.isEnabled(), soon).toBe(true);
    expect(await win.getByTestId('own-review-costs').innerText()).toMatch(/1 extra session[\s\S]*Goes to Scripted \(127\.0\.0\.1:\d+\)/);
    await both('before');
    expect(reviewTurns()).toBe(0);
    await start.click();
    await panel.getByText('Review: Reviewing').waitFor(soon);
    held.resolve();
    await panel.getByText('Every sum is wrong: it subtracts.').waitFor(soon);
    const card = win.getByTestId('own-review').filter({ has: win.getByRole('button', { name: 'Put away' }) });
    await card.waitFor();
    await both('result');
    expect(await invoke('sessions:transcript', { id: mine.id })).toEqual([]);
    expect(git(project, 'status', '--porcelain')).toBe('');
    await card.getByRole('button', { name: 'Send findings to the session' }).click();
    await expect.poll(async () => (await invoke('sessions:transcript', { id: mine.id })).filter((item) => item.kind === 'user' && item.text.includes('it subtracts')).length, soon).toBe(1);

    const notes = path.join(dir, 'notes');
    await fs.mkdir(notes);
    await fs.writeFile(path.join(notes, 'plan.md'), '# Plan\n');
    await fs.writeFile(path.join(notes, '.env'), 'KEY=fixture\n');
    await invoke('sessions:create', { title: 'Notes', config: { harness: 'claude', projectRoot: notes, permissionMode: 'ask', useWorktree: false } });
    await win.getByText('Notes', { exact: true }).first().click();
    await panel.getByRole('button', { name: 'Review this change…' }).click();
    await win.getByRole('group', { name: 'Files' }).getByText('plan.md').click();
    expect(await start.isEnabled()).toBe(false);
    await win.getByLabel('Run it on').selectOption('session');
    await expect.poll(() => start.isEnabled(), soon).toBe(true);
    await win.getByTestId('own-review-left-out').locator('summary').click();
    await win.getByTestId('own-review-left-out').getByText('may hold a password or key').waitFor();
    await both('folder-before');
    await start.click();
    await panel.getByText('Report: Nothing found').waitFor(soon);
    expect(await panel.innerText()).not.toMatch(/commit|merge/i);
    await both('folder-result');
    expect((await fs.readdir(notes)).sort()).toEqual(['.env', 'plan.md']);
    expect(reviewTurns()).toBe(4);
  }, 240_000);

  it('keeps long decision options readable (many=true)', () => checkDecisionLayout(true), 120_000);
  it('keeps long decision options readable (many=false)', () => checkDecisionLayout(false), 120_000);

  async function checkDecisionLayout(many: boolean) {
    const options = [
      { label: 'Direct LAN and VPN connections between trusted machines', does: 'Connect directly to a machine on your local network or through a private VPN without routing traffic through a relay.' },
      { label: 'Encrypted relay for machines behind different firewalls', does: 'Forward encrypted messages through a shared service when a direct connection is unavailable.' },
      { label: 'Queue and runner for unattended background jobs', does: 'Keep queued jobs available until the selected machine comes online and its runner can start the work.' },
      { label: 'Machine picker and live view of each remote workspace', does: 'Choose a connected machine and follow its progress without leaving the current conversation.' }
    ];
    const { win, shot } = await open({
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: (turn) => isBot(turn) && turn.step === 0 ? { calls: [{ tool: 'ask_decision', args: {
        question: 'Which parts of the remote desktop experience should we include in the first version for people who work across multiple machines?',
        why: 'Direct connections are simpler to set up on a trusted network, while a relay and a queue let people work away from home or when a machine is offline.',
        options, many, recommended: 1
      } }] } : { text: 'Waiting for your choice.' }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Desktop Dev');
    await say(win, 'Plan remote access');
    const place = win.getByTestId('bot-decisions');
    await place.getByText('1 decision waits for you').waitFor(soon);
    await win.getByRole('button', { name: 'Close panel' }).click();
    await win.getByRole('button', { name: 'Hide sidebar' }).click();
    for (const width of [804, 480]) {
      await win.setViewportSize({ width, height: 593 });
      await shot(`options-${many}-${width}`);
      const widths = await place.locator('.bot-option-text').evaluateAll((items) => items.map((item) => item.clientWidth / item.parentElement!.clientWidth));
      expect(widths).toHaveLength(options.length);
      expect(Math.min(...widths)).toBeGreaterThan(0.7);
      expect(await place.getByRole('list').evaluate((list) => list.scrollWidth - list.clientWidth)).toBeLessThanOrEqual(1);
      const choices = place.locator('.bot-options').getByRole(many ? 'checkbox' : 'button');
      expect(await choices.count()).toBe(options.length);
      for (const control of [
        ...await choices.all(), place.getByLabel('Other answer'),
        place.getByRole('button', { name: 'Send' }), place.getByRole('button', { name: 'Dismiss' })
      ]) {
        await control.scrollIntoViewIfNeeded();
        expect(await control.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        })).toBe(true);
      }
      await shot(`options-footer-${many}-${width}`);
    }
  }

  it('B-60: collects a question and a merge above the message box, and starts what the user clicks', async () => {
    const { win, shot, invoke } = await open({
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: (turn) => {
        if (!isBot(turn)) return turn.prompt.includes('Fix the flicker') ? fix(turn, 'sidebar.ts', 'export const redrawOnFocus = false;', 'Stop the flicker') : { text: 'Done. Nothing to merge.' };
        if (turn.prompt.includes('The user answered your question')) return turn.step === 0 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Cache the icons', brief: 'Look at the icons.' } }] } : { text: 'Started.' };
        if (told(turn, 'github.com') && turn.step === 0) return { calls: [
          { tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'The sidebar no longer redraws when the window gets focus.', ask: true } },
          { tool: 'ask_decision', args: { question: 'Should the icons be cached next?', why: 'They are read from disk on every redraw, which takes most of the time that is left.', recommended: 1, options: [
            { label: 'Cache them', does: 'I start a job that keeps the icons in memory and opens a pull request.', start_job: { project: 'desktop', title: 'Cache the icons' }, effort: 'high' },
            { label: 'Leave them', does: 'Nothing changes. The sidebar stays a little slower.' }
          ] } }
        ] };
        if (turn.prompt.includes('Please fix the sidebar') && turn.step === 0) return { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the flicker', brief: 'Fix the flicker and open a pull request.' } }] };
        return { text: told(turn, 'github.com') ? 'Two decisions wait for you above the message box.' : 'On it.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Desktop Dev');
    await say(win, 'Please fix the sidebar');
    const place = win.getByTestId('bot-decisions');
    await place.getByText('2 decisions wait for you').waitFor(soon);
    await place.getByRole('button', { name: 'Confirm squash and merge' }).waitFor(soon);
    await win.getByTestId('bot-row').getByText('Needs you: Should the icons be cached next?').waitFor();
    const [cards, composer] = [(await place.boundingBox())!, (await win.locator('.composer').boundingBox())!];
    expect(cards.y + cards.height, 'right above the message box').toBeLessThanOrEqual(composer.y);
    expect(composer.y - cards.y - cards.height).toBeLessThan(24);
    for (const theme of ['light', 'dark'] as const) {
      await invoke('settings:update', { theme });
      await win.locator(`html[data-theme="${theme}"]`).waitFor();
      await shot(`decisions-${theme}`);
    }
    await win.getByText('Two decisions wait for you above the message box.').waitFor(soon);
    await expect.poll(() => win.getByRole('button', { name: /Jump to latest/ }).count(), { message: 'the end of the chat stays in view above them' }).toBe(0);
    await invoke('settings:update', { uiMode: 'zen' });
    await win.locator('html[data-ui="zen"]').waitFor();
    await shot('decisions-zen');
    await invoke('settings:update', { uiMode: 'standard' });
    await win.getByRole('button', { name: 'Close panel' }).click();
    await win.getByRole('button', { name: 'Hide sidebar' }).click();
    const size = await win.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await win.setViewportSize({ width: 640, height: 700 });
    expect(await place.evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing is cut off when narrow').toBe(true);
    await shot('decisions-narrow');
    await win.setViewportSize(size);
    await win.getByRole('button', { name: 'Show sidebar' }).click();

    const choice = place.getByRole('button', { name: 'Cache them Recommended' });
    await choice.focus();
    await win.keyboard.press('Enter');
    await place.getByText('1 decision waits for you').waitFor(soon);
    await expect.poll(async () => (await jobs()).map(({ title, effort }) => [title, effort]), soon).toContainEqual(['Cache the icons', 'high']);
    await win.getByTestId('bot-decision-card').getByText('You chose “Cache them”.').waitFor(soon);
    expect((await world!.github()).prs, 'the answer merged nothing').toMatchObject([{ state: 'OPEN' }]);
    await shot('decisions-answered');
  }, 120_000);

  it('R07: once a project is switched on, reviews what a builder hands over by itself, and stops for one job at a click', async () => {
    const report = `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, axis: 'standards', outcome: 'pass', findings: [], inspected: ['add.mjs'], limitations: ['Nothing was run.'] })}\n\`\`\``;
    const handed: string[] = [];
    const { win, shot, project, invoke } = await open({
      files: { 'add.mjs': 'export const add = (a, b) => a + b;\n' },
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 900 } },
      answer: (turn) => {
        if (isBot(turn)) return !turn.prompt.includes('Tidy the sums') ? { text: 'All right.' } : turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Tidy the sums', brief: 'Tidy add.mjs without changing what it does.\n\nAcceptance criteria:\n1. It still adds two numbers.' } }] };
        if (turn.prompt.includes('Review the commit in this folder')) return turn.step ? { text: report } : { calls: [{ tool: 'Read', args: { file_path: 'input/diff.patch' } }] };
        if (!turn.prompt.includes('Tidy add.mjs')) return { text: 'Sums' };
        if (turn.step === 0) return { calls: [{ tool: 'Bash', args: { command: "echo '// Sums.' >> add.mjs && git commit -qam 'Tidy the sums' && git rev-parse HEAD", description: 'Tidy and commit' } }] };
        if (turn.step === 1) return { calls: [{ tool: 'submit_candidate', args: { commit: /[0-9a-f]{40}/.exec(turn.results.join(' '))?.[0] ?? 'none' } }] };
        handed.push(turn.results.join(' '));
        return { text: 'Tidied.' };
      }
    });
    const both = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await invoke('settings:update', { theme });
        await win.locator(`html[data-theme="${theme}"]`).waitFor();
        await win.waitForTimeout(400);
        await shot(`auto-${name}-${theme}`);
      }
    };
    await makeBot(win, 'Desktop Dev');
    expect(await invoke('bots:snapshot', undefined)).not.toHaveProperty('autoReviews');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const pick = win.getByLabel(/^Automatic reviews in /);
    await pick.scrollIntoViewIfNeeded();
    expect(await pick.inputValue()).toBe('off');
    await pick.selectOption('repair');
    const terms = win.getByTestId('auto-terms');
    await terms.waitFor();
    expect(await terms.innerText()).toMatch(/Up to 5 extra sessions per job, 9 at most[\s\S]*Code and task go to Scripted \(127\.0\.0\.1:\d+\)\. Desktop Dev: [\s\S]*API bill[\s\S]*never merges/);
    expect(await terms.getByRole('checkbox').isChecked(), 'repair was picked').toBe(true);
    await both('project-dialog');
    await win.getByRole('button', { name: 'Switch on' }).click();
    await expect.poll(() => pick.inputValue(), soon).toBe('repair');
    await both('settings');
    await win.getByRole('button', { name: 'Cancel' }).click();

    // Nobody clicks anything from here on.
    await say(win, 'Tidy the sums, please');
    await expect.poll(async () => (await invoke('bots:snapshot', undefined)).reviews?.[0]?.rounds.map(({ status }) => status), soon).toEqual(['passed']);
    expect(handed.join()).toContain('is handed over');
    const [job] = await jobs();
    const { reviews } = await invoke('bots:snapshot', undefined);
    expect(reviews).toMatchObject([{ used: 1, rounds: [{ axis: 'standards', head: git(project, 'rev-parse', job!.worktree!.branch) }] }]);
    expect((await world!.github()).prs).toEqual([]);
    const card = win.getByTestId('bot-job').last();
    const line = card.getByTestId('auto-review');
    await line.getByText('Automatic reviews on, with one repair').waitFor(soon);
    await line.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await both('card-on');

    await card.getByRole('button', { name: 'Stop automatic reviews' }).click();
    await line.getByText('You switched them off for this job.').waitFor(soon);
    await both('card-off');
    await card.getByRole('button', { name: 'Review automatically' }).click();
    await terms.waitFor();
    expect(await terms.getByLabel(/Your criteria/).inputValue()).toBe('It still adds two numbers.');
    expect(await terms.getByRole('checkbox').isChecked()).toBe(false);
    await both('job-dialog');
    // Unfolded, with a notice on screen, in a small window: the buttons can still be reached.
    await terms.getByText('More details').click();
    for (const size of [{ width: 1280, height: 900 }, { width: 620, height: 520 }]) {
      await win.setViewportSize(size);
      expect(await win.locator('.toast').count()).toBeGreaterThan(0);
      for (const name of ['Cancel', 'Switch on']) await win.getByRole('dialog').getByRole('button', { name, exact: true }).click({ trial: true, timeout: 5000 });
      await shot(`auto-job-dialog-open-${size.width}`);
    }
    await win.getByRole('button', { name: 'Cancel' }).click();
    expect((await invoke('bots:snapshot', undefined)).autoReviews?.jobs).toMatchObject([{ mode: 'off', from: 'job' }]);
  }, 240_000);

  it('N06, N11: keeps a review valid when somebody else merges, and takes a project’s draft rule once the user confirms it', async () => {
    const report = `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, axis: 'standards', outcome: 'pass', findings: [], inspected: ['title.txt'], limitations: ['Nothing was run.'] })}\n\`\`\``;
    const { win, shot, project, origin, invoke } = await open({
      files: { 'AGENTS.md': 'Keep the PR a draft while required proof is missing.\n' },
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 900 } },
      answer: (turn) => {
        if (isBot(turn)) {
          if (turn.prompt.includes('Is it ready')) return turn.step ? { text: 'I asked you with a card.' } : { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'The title is right.' } }] };
          return !turn.prompt.includes('Fix the title') ? { text: 'All right.' } : turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Fix the title', brief: 'Correct title.txt and open a pull request.' } }] };
        }
        if (turn.prompt.includes('Review the commit in this folder')) return turn.step ? { text: report } : { calls: [{ tool: 'Read', args: { file_path: 'input/diff.patch' } }] };
        return turn.prompt.includes('Correct title.txt') ? fix(turn, 'title.txt', 'Title', 'Fix the title') : { text: 'Title' };
      }
    });
    const both = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await invoke('settings:update', { theme });
        await win.locator(`html[data-theme="${theme}"]`).waitFor();
        await win.waitForTimeout(400);
        await shot(`${name}-${theme}`);
      }
    };
    await makeBot(win, 'Desktop Dev');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const rules = win.getByTestId('bot-pull-requests');
    await rules.getByText('AGENTS.md says:').waitFor(soon);
    await rules.scrollIntoViewIfNeeded();
    await both('draft-rule');
    await rules.getByRole('button', { name: 'Use drafts' }).click();
    await expect.poll(async () => Object.values((await invoke('settings:get', undefined)).folderSessionDefaults ?? {}).map(({ pullRequests }) => pullRequests), soon).toEqual(['draft']);
    await win.getByRole('button', { name: 'Cancel' }).click();

    await say(win, 'Fix the title, please');
    await expect.poll(async () => (await jobs())[0]?.pr?.number, soon).toBe(1);
    const [job] = await jobs();
    await expect.poll(async () => (await invoke('bots:reviewQuote', { id: job!.id })).held, soon).toBeUndefined();
    await win.getByTestId('bot-job').last().getByRole('button', { name: 'Review', exact: true }).click();
    await win.getByRole('button', { name: 'Start review' }).click();
    await expect.poll(async () => (await invoke('bots:snapshot', undefined)).reviews?.[0]?.rounds.map(({ status }) => status), soon).toEqual(['passed']);

    // Somebody else's change lands, in a file this one has nothing to do with.
    const other = path.join(world!.dir, 'other');
    git(world!.dir, 'clone', '-q', origin, other);
    await fs.mkdir(path.join(other, 'docs'));
    await fs.writeFile(path.join(other, 'docs', 'far.md'), 'Far away.\n');
    git(other, 'add', '-A');
    git(other, '-c', 'user.name=Mika', '-c', 'user.email=mika@example.invalid', 'commit', '-qm', 'Far away');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const tip = git(other, 'rev-parse', 'HEAD');
    await say(win, `Is it ready, ${job!.id}?`);
    const base = win.getByTestId('bot-job').last().getByTestId('review-base');
    await base.waitFor(soon);
    expect(await base.textContent()).toMatch(new RegExp(`^Reviewed on main [0-9a-f]{8}\\. Still valid on ${tip.slice(0, 8)}: no shared files\\.$`));
    await base.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await both('review-still-valid');
    // One reviewer, and nothing was merged or pushed for it.
    expect((await invoke('bots:snapshot', undefined)).reviews?.[0]).toMatchObject({ used: 1 });
    expect(git(origin, 'rev-parse', 'main')).toBe(tip);
    expect(git(project, 'rev-parse', job!.worktree!.branch)).toBe(git(origin, 'rev-parse', job!.worktree!.branch));
  }, 240_000);

  it('shows what exactly holds a job’s pull request, from the engine’s records, the target’s rules, CI and people', async () => {
    const check = (id: string, over: object) => ({ id, description: id, kinds: ['lint'], source: 'run', report: 'exit', ...over });
    const checks = [
      check('static.lint', { description: 'Lint' }), check('offline.changed-tests', { description: 'Tests this change affects', kinds: ['unit'], report: 'junit' }),
      { id: 'live.approval', description: 'Live approval check', kinds: ['release'], source: 'attested', attestedBy: ['runner', 'approver'], waivable: true }
    ];
    const rule = { id: 'default', require: checks.map(({ id }) => id) };
    const policy = JSON.stringify({ version: 2, checks, rules: [], fallback: rule });
    const { win, shot, project, origin, invoke, setGithub } = await open({
      files: { '.gitignore': 'node_modules/\n.vocs-code/\n.vstack-state/\n', '.vstack/policy.json': policy, '.vstack/develop.mjs': "throw new Error('must not run');\n" },
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 1000 } },
      answer: (turn) => {
        if (isBot(turn)) return !turn.prompt.includes('Fix the title') ? { text: 'All right.' } : turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Fix the title', brief: 'Correct title.txt and open a pull request.' } }] };
        if (!turn.prompt.includes('Correct title.txt')) return { text: 'Title' };
        return turn.step ? { text: 'Done: https://github.com/acme/desktop/pull/1' } : { calls: [{ tool: 'Bash', args: { description: 'Fix, push and open a pull request', command: "echo Title > title.txt && git add -A && git commit -qm 'Fix the title' && git push -q -u origin HEAD && gh pr create --base develop --title 'Fix the title' --body 'Checked by hand.'" } }] };
      }
    });
    git(project, 'push', '-q', 'origin', 'main:develop');
    await makeBot(win, 'Desktop Dev');
    await say(win, 'Fix the title, please');
    await expect.poll(async () => (await jobs())[0]?.pr?.number, soon).toBe(1);
    const [job] = await jobs();
    const [base, head] = [git(origin, 'rev-parse', 'develop'), git(origin, 'rev-parse', job!.worktree!.branch)];

    // What the engine and the helper would have saved: one suite with a skipped test, and a live check nobody ran.
    const pins = { schemaVersion: 2, vstack: '0.3.0', profile: 'project', level: 'V1', policySource: { mode: 'base', path: '.vstack/policy.json' }, binding: { base, candidate: head, patchId: 'patch', policySha256: sha256(policy), taskSha256: 'f'.repeat(64) } };
    const at = new Date().toISOString();
    const result = (entry: (typeof checks)[number], over: object) => ({ id: entry.id, source: entry.source, definitionSha256: sha256(canonicalJson(entry)), inputsSha256: '1'.repeat(64), ...over });
    const plan = JSON.stringify({ ...pins, checks, rules: [rule], approvals: [], reviews: [{ role: 'reviewer', agentAllowed: true }], violations: [], errors: [], reasons: [] });
    const report = JSON.stringify({ ...pins, runtime: { platform: process.platform }, startedAt: at, finishedAt: at, outcome: 'FAIL', reasons: [{ code: 'CHECK_FAILED', check: 'offline.changed-tests' }, { code: 'CHECK_NOT_RUN', check: 'live.approval' }], checks: [
      result(checks[0]!, { status: 'PASS', exitCode: 0 }), result(checks[1]!, { status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', exitCode: 0, counts: { tests: 42, pass: 41, fail: 0, skipped: 1, cancelled: 0, todo: 0 } }), result(checks[2]!, { status: 'NOT_RUN' })
    ] });
    const evidence = path.join(project, '.vstack-state', 'evidence');
    await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, 'x.plan.json'), plan);
    await fs.writeFile(path.join(evidence, 'x.vstack-report.json'), report);
    await fs.writeFile(path.join(evidence, 'x.develop.json'), JSON.stringify({
      schemaVersion: 1, helperBlob: git(project, 'rev-parse', `${base}:.vstack/develop.mjs`), planSha256: sha256(plan), reportSha256: sha256(report), exitCode: 2,
      output: { baseRefName: 'develop', headRefName: job!.worktree!.branch, baseRefOid: base, headRefOid: head, blocked: [], evidence: ['offline.changed-tests: review 1 skips against base', 'live.approval'], advisory: [] }
    }));
    await setGithub((state) => { state.prs[0]!.statusCheckRollup = [{ __typename: 'CheckRun', name: 'typecheck · test · build (ubuntu)', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: '', startedAt: at }]; });
    const state = async () => [git(project, 'for-each-ref'), (await fs.readdir(evidence)).join(), (await invoke('sessions:list', undefined)).map(({ id }) => id).join()];
    const before = await state();

    const panel = win.getByTestId('bot-job').last().getByTestId('verification-panel');
    await panel.locator('> summary').click();
    await panel.getByText('What holds this change: Held').waitFor(soon);
    const text = await panel.innerText();
    for (const part of [/Engine outcome\s+FAIL\s+No test failed\. It says FAIL because tests were skipped\.\s+41 tests run, 1 skipped/, /Develop checklist\s+Evidence needed\s+Nothing is blocked\./, /Hosted CI\s+Running/, /People’s decisions\s+0 of 2 given/,
      /Who can act: a separate reviewer \(1\)/, /Who can act: the repository’s owner \(1\)[\s\S]*Live approval check[\s\S]*NOT_RUN/, /Who can act: GitHub \(1\)/, /Who can act: nobody in the app yet \(1\)[\s\S]*Tests this change affects/]) expect(text).toMatch(part);
    // Which tests really ran: first with a shard that never reported, then with all of them.
    const ran = panel.getByTestId('test-matrix-section');
    await ran.locator('> summary').click();
    await ran.getByText('CI has not run for commit').waitFor(soon);
    for (const [saved, verdict, said] of [['incomplete', 'Incomplete', /4 of 5 expected[\s\S]*Offline tests 2 of 3\s+unknown\s+Not confirmed\s+No report arrived\./], ['complete', 'Complete', /5 of 5 expected[\s\S]*Bots E2E 1 of 2\s+10 run, 0 skipped\s+Ran[\s\S]*macOS\s+All tests\s+–\s+Not run/]] as const) {
      await setGithub((state) => { state.matrix = { schemaVersion: 1, repository: 'acme/desktop', kind: 'develop-pr', commit: 'c'.repeat(40), head, runId: 1, attempt: 1, source: 'target', ...testMatrix[saved] }; });
      await ran.getByRole('button', { name: 'Read tests again' }).click();
      await ran.getByText(`Which tests really ran: ${verdict}`).waitFor(soon);
      expect(await ran.innerText()).toMatch(said);
      await ran.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await shot(`tests-${saved}`);
    }
    // Unfolding it in the conversation leaves the strip above the composer as it was.
    expect(await win.getByTestId('ongoing-jobs').getByTestId('verification-sources').count()).toBe(0);
    for (const theme of ['light', 'dark'] as const) {
      await invoke('settings:update', { theme });
      await win.locator(`html[data-theme="${theme}"]`).waitFor();
      await win.waitForTimeout(400);
      await panel.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await shot(`holds-${theme}`);
    }
    await invoke('settings:update', { theme: 'light' });
    await win.setViewportSize({ width: 520, height: 1000 });
    await win.locator('.sidebar-backdrop').click({ position: { x: 400, y: 600 } });
    // The app sees CI running on its next look, which makes the panel read again.
    await win.getByTestId('bot-job').last().locator('.bot-pill').getByText('Checks running').waitFor(soon);
    await panel.getByText('What holds this change: Held').waitFor(soon);
    await win.waitForTimeout(400);
    await panel.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await shot('holds-narrow');
    // Looking opened no session and changed nothing.
    expect(await state()).toEqual(before);
    expect(await jobs()).toMatchObject([{ id: job!.id, pr: { state: 'open' } }]);

    // Instead of this commit, one with the same files was checked an hour ago. That is shown only once it is switched on.
    expect(await panel.getByTestId('check-uses').count()).toBe(0);
    const twin = git(project, 'commit-tree', `${head}^{tree}`, '-p', base, '-m', 'The same files');
    const earlier = new Date(Date.now() - 60 * 60_000).toISOString();
    const runtime = { platform: process.platform, arch: process.arch, node: execFileSync('node', ['--version'], { encoding: 'utf8' }).trim(), git: git(project, '--version') };
    await fs.writeFile(path.join(evidence, 'x.vstack-report.json'), JSON.stringify({ ...JSON.parse(report) as object, binding: { ...pins.binding, candidate: twin }, runtime, startedAt: earlier, finishedAt: earlier }));
    await win.setViewportSize({ width: 1280, height: 1000 });
    expect((await invoke('bots:tuning', { reuse: true })).message).toBe('Saved');
    await panel.getByRole('button', { name: 'Read again' }).click();
    const uses = panel.getByTestId('check-uses');
    await uses.locator('summary').click();
    expect(await uses.locator('li').evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.use))).toEqual(['again', 'again', 'reused']);
    expect(await uses.locator('[data-use="reused"]').innerText()).toMatch(new RegExp(`^static\\.lint\\s*Reused from commit ${twin.slice(0, 8)}, run 1h ago`));
    // It settles nothing.
    expect(await panel.locator('[data-testid="verification-item"][data-id="static.lint"]').getAttribute('data-state')).toBe('open');
    await uses.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot('check-uses');
  }, 180_000);

  it('shows in the project view what its checks and reviews took, from the records, and calls the rest unknown', async () => {
    const { dir, shot, project, invoke } = await open({ answer: () => ({ text: 'Ready.' }), settings: { uiMode: 'standard', theme: 'light', sidebarView: 'folders', windowBounds: { width: 1280, height: 900 } } });
    const evidence = path.join(project, '.vstack-state', 'evidence');
    await fs.mkdir(evidence, { recursive: true });
    const day = Date.parse('2026-12-01T09:00:00Z');
    // All of it is made up.
    for (let n = 0; n < 24; n++) {
      const sha = n.toString(16).padStart(40, '0');
      const check = (id: string, durationMs: number) => ({ id, source: 'run', status: 'PASS', exitCode: 0, durationMs, definitionSha256: sha256(id), inputsSha256: sha256(String(n % 6 === 5 ? n - 1 : n)) });
      await fs.writeFile(path.join(evidence, `${n}.vstack-report.json`), JSON.stringify({
        schemaVersion: 2, vstack: '0.3.0', profile: 'project', level: 'V1', policySource: { mode: 'base', path: '.vstack/policy.json' }, binding: { base: 'b'.repeat(40), candidate: sha, patchId: 'p', policySha256: 'c'.repeat(64), taskSha256: 'd'.repeat(64) },
        runtime: { platform: process.platform }, startedAt: new Date(day + n * 3_600_000).toISOString(), finishedAt: new Date(day + n * 3_600_000 + 900_000).toISOString(), outcome: 'PASS', reasons: [],
        checks: [check('static.typecheck', 40_000 + n * 500), check('static.lint', 30_000 + n * 300), check('offline.changed-tests', 200_000 + n * 9000)]
      }));
    }
    const make = (title: string) => invoke('sessions:create', { title, config: { harness: 'claude', projectRoot: project, permissionMode: 'ask', useWorktree: false } });
    const [session, silent] = [await make('Counted'), await make('Says nothing')];
    await world!.app.close();
    const index = path.join(dir, 'data', 'sessions.json');
    const usage = { inputTokens: 52_000, outputTokens: 6000, cacheReadTokens: 310_000, cacheWriteTokens: 18_000, reasoningTokens: 0, costUsd: 0.84, turns: 4 };
    await fs.writeFile(index, JSON.stringify((JSON.parse(await fs.readFile(index, 'utf8')) as { id: string }[]).map((meta) => meta.id === session.id ? { ...meta, usage } : meta)));
    const scope = { v: 1, id: 'scope_made_up', botId: 'bot_a', jobId: 'job_a', jobTitle: 'Made up', projectRoot: project, target: 'main', builderSessionId: 's_builder', generation: 1, repair: true, briefs: [{ revision: 1, text: 'Do it', at: 1 }], createdAt: 1, updatedAt: Date.now() };
    const attempt = (n: number, sessionId: string) => ({ v: 1, id: `rev_${n}`, scopeId: scope.id, candidateId: 'cand_a', axis: 'standards', round: 1, why: 'first', generation: 1, sessionId, status: 'passed', createdAt: day + n * 1000, startedAt: day + n * 1000 + 20_000 * n, endedAt: day + 260_000 + n * 50_000 });
    await fs.writeFile(path.join(dir, 'data', 'bot-reviews.json'), JSON.stringify({ version: 1, scopes: [scope], candidates: [{ v: 1, id: 'cand_a', scopeId: scope.id, head: 'a'.repeat(40), target: { name: 'main', sha: 'b'.repeat(40) }, mergeBase: 'b'.repeat(40), patchId: 'p', brief: 1, rulesDigest: 'r', by: 'you', at: 1 }], attempts: [attempt(1, session.id), attempt(2, session.id), attempt(3, silent.id)], findings: [], operations: [] }));
    await world!.relaunch({ closed: true });
    const view = world!.win;
    await view.locator('.project-header').first().click({ button: 'right' });
    await view.getByTestId('context-menu').getByText('Verification', { exact: true }).click();
    const costs = view.getByRole('dialog', { name: 'Verification · desktop' }).getByTestId('project-costs');
    await costs.locator('> summary').click();
    await costs.getByRole('region', { name: 'Checks' }).waitFor(soon);
    const text = await costs.innerText();
    for (const part of [/Tokens\s+386k, and 1 session unknown/, /Model cost\s+\$0\.84, and 1 session unknown/, /Working\s+\S+ \S+\s+Too few/, /Reports\s+24, since/, /offline\.changed-tests\s+\S+ \S+\s+\S+ \S+/, /Ran again on the same\s+12 runs/, /Not known here/]) expect(text).toMatch(part);
    for (const theme of ['light', 'dark'] as const) {
      await world!.invoke('settings:update', { theme });
      await view.locator(`html[data-theme="${theme}"]`).waitFor();
      await view.waitForTimeout(400);
      await costs.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await world!.win.screenshot({ path: path.join(shots, `bots-costs-${theme}.png`) });
    }
    await view.setViewportSize({ width: 520, height: 900 });
    await view.waitForTimeout(300);
    expect(await costs.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await shot('costs-narrow');
  }, 120_000);

  it('validates and saves concurrent jobs in Bot settings', async () => {
    const { win, shot, invoke } = await open({ answer: () => ({ text: 'Ready.' }) });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Helper');
    const edit = win.getByRole('button', { name: 'Bot settings' });
    await edit.click();
    const settings = win.getByRole('dialog', { name: 'Helper settings' });
    const limit = settings.getByLabel('Maximum concurrent jobs');
    const save = settings.getByRole('button', { name: 'Save' });
    expect(await limit.inputValue()).toBe('3');
    for (const invalid of ['', '0', '21', '1.5']) {
      await limit.fill(invalid);
      expect(await save.isDisabled()).toBe(true);
    }
    await limit.fill('20');
    await save.click();
    await settings.waitFor({ state: 'detached' });
    expect((await invoke('bots:snapshot', undefined)).bots[0]?.maxWorkingJobs).toBe(20);
    await edit.click();
    expect(await limit.inputValue()).toBe('20');
    await limit.scrollIntoViewIfNeeded();
    await shot('concurrent-jobs');
  });

  it('B-12, B-15, B-21: suggests, merges by itself when allowed, and keeps dropped work restorable', async () => {
    const ideas: Record<string, { title: string; file: string }> = {
      first: { title: 'Cache the toolbar icons', file: 'icons.ts' }, second: { title: 'Rewrite it in another framework', file: 'none.ts' }, third: { title: 'Speed up the slowest test', file: 'speed.ts' }
    };
    const { win, shot } = await open({
      answer: (turn) => {
        if (!isBot(turn)) {
          if (turn.prompt.includes('Try the risky idea')) {
            return turn.step === 0 ? { calls: [{ tool: 'Bash', args: { command: "printf 'half done\\n' > risky.txt", description: 'Start on it' } }] } : { text: 'Halfway there. Should I go on?' };
          }
          const idea = Object.values(ideas).find(({ title }) => turn.prompt.includes(`Do this: ${title}`));
          return idea ? fix(turn, idea.file, 'export {};', idea.title) : { text: 'Title' };
        }
        const asked = Object.keys(ideas).find((word) => turn.prompt.endsWith(`Suggest the ${word} thing`));
        if (asked) {
          const { title } = ideas[asked]!;
          return turn.step === 0 ? { calls: [{ tool: 'suggest', args: { project: 'desktop', title, reason: 'I saw it while reading the code.', brief: `Do this: ${title}` } }] } : { text: 'That is all I have.' };
        }
        if (turn.prompt.endsWith('Try something risky')) {
          return turn.step === 0 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Risky idea', brief: 'Try the risky idea' } }] } : { text: 'Trying it.' };
        }
        if ((told(turn, 'github.com', 'finished a turn') || told(turn, 'call request_merge')) && turn.step === 0) return { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'Checked by hand.' } }] };
        return { text: 'Noted.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Helper');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const settings = win.getByRole('dialog', { name: 'Helper settings' });
    await settings.getByLabel('Merging').selectOption('auto');
    await settings.getByRole('button', { name: 'Save' }).click();
    await settings.waitFor({ state: 'detached' });

    const suggestion = (title: string) => win.getByRole('article', { name: `Suggestion: ${title}` });
    await say(win, 'Suggest the first thing');
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).waitFor(soon);
    await shot('suggestion');
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).click();
    // The answer reads like the button did; it is saved once the button is gone.
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).waitFor({ state: 'detached' });
    await suggestion(ideas.first!.title).getByText('Not now', { exact: true }).waitFor();
    await say(win, 'Suggest the second thing');
    await suggestion(ideas.second!.title).getByRole('button', { name: 'Don’t suggest this' }).click(soon);
    await win.getByRole('button', { name: 'Memory', exact: true }).click();
    await expect.poll(() => win.getByTestId('bot-memory-row').locator('textarea').inputValue()).toContain(ideas.second!.title);
    expect(await jobs()).toEqual([]);

    await win.getByRole('button', { name: 'Jobs', exact: true }).click();
    await world!.setGithub((state) => { state.checking = true; });
    await say(win, 'Suggest the third thing');
    await suggestion(ideas.third!.title).getByRole('button', { name: 'Start' }).click(soon);
    const panel = win.getByTestId('bot-jobs');
    const third = panel.getByRole('article', { name: `Job: ${ideas.third!.title}` });
    await third.getByText('merges when its checks pass').waitFor(soon);
    await third.getByText('medium', { exact: true }).waitFor();
    await shot('waiting');
    await third.getByRole('button', { name: 'Ask me first' }).click();
    await third.getByText('asks you when its checks pass').waitFor(soon);
    expect(await jobs()).toMatchObject([{ mayMerge: false, pr: { state: 'open' } }]);
    await world!.setGithub((state) => {
      state.checking = false;
      state.prs[0]!.lineComments = [{ id: 5, user: { login: 'mika' }, body: 'Is this needed?', path: 'speed.ts', line: 1, created_at: new Date().toISOString() }];
    });
    await third.getByRole('button', { name: 'Merge when ready' }).click();
    // The bot reads the review first, and asks again.
    await third.and(win.locator('[data-status="done"]')).waitFor(soon);
    expect(world!.model.turns.some((turn) => isBot(turn) && turn.prompt.includes('mika on speed.ts:1: Is this needed?'))).toBe(true);
    expect(await jobs()).toMatchObject([{ mergedBy: 'bot', ended: { outcome: 'landed' }, cleanup: { state: 'done' } }]);
    expect(await win.getByRole('button', { name: 'Confirm squash and merge' }).count(), 'nobody was asked').toBe(0);
    expect(git(world!.origin, 'show', '--name-only', '--format=', 'main')).toBe('speed.ts');
    expect(worktrees()).toBe(1);

    await say(win, 'Try something risky');
    const risky = panel.getByRole('article', { name: 'Job: Risky idea' });
    await expect.poll(async () => (await jobs()).find((job) => job.title === 'Risky idea')?.seenTurns ?? {}, soon).not.toEqual({});
    const dropped = (await jobs()).find((job) => job.title === 'Risky idea')!;
    await risky.getByRole('button', { name: 'Drop' }).click();
    await win.getByRole('button', { name: 'Drop job' }).click();
    await risky.getByRole('button', { name: 'Restore branch' }).waitFor(soon);
    expect(await there(dropped.worktree!.path)).toBe(false);
    expect(worktrees()).toBe(1);
    await shot('dropped');
    await risky.getByRole('button', { name: 'Restore branch' }).click();
    await expect.poll(() => git(world!.project, 'branch', '--list', dropped.worktree!.branch), soon).not.toBe('');
    expect(git(world!.project, 'show', '--name-only', '--format=', dropped.worktree!.branch)).toBe('risky.txt');
  }, 240_000);

  it('N20: once switched on, merges two jobs for one branch in their order, shows whose turn it is, and keeps it over a restart', async () => {
    const files: Record<string, string> = { 'Cache the icons': 'icons.ts', 'Speed up the tests': 'speed.ts' };
    const { win, shot } = await open({
      answer: async (turn) => {
        if (!isBot(turn)) {
          const title = Object.keys(files).find((name) => turn.prompt.includes(`Do this: ${name}`));
          // The stand-in for GitHub gives two that are opened in one moment the same number.
          if (title === 'Speed up the tests' && !turn.step) await expect.poll(async () => (await world!.github()).prs.length, soon).toBe(1);
          return title ? fix(turn, files[title]!, 'export {};', title) : { text: 'Title' };
        }
        if (turn.prompt.endsWith('Do both')) return turn.step === 0 ? { calls: Object.keys(files).map((title) => ({ tool: 'start_job', args: { project: 'desktop', title, brief: `Do this: ${title}` } })) } : { text: 'Both are on their way.' };
        if (turn.prompt.includes('Updates from Vocs Code') && turn.step === 0) return { calls: [...new Set(turn.prompt.match(/job_[a-f0-9]{6}/g))].map((job) => ({ tool: 'request_merge', args: { job, summary: 'Checked by hand.' } })) };
        return { text: 'Noted.' };
      }
    });
    await win.locator('.sidebar-bottom').getByRole('button', { name: 'Settings', exact: true }).click();
    await win.getByText('Merge bot jobs into the same branch in the order they asked').click();
    await expect.poll(async () => (await world!.invoke('bots:snapshot', undefined)).mergeQueue, soon).toEqual({ on: true, waiting: [] });
    await win.getByRole('heading', { name: 'Merges in order' }).scrollIntoViewIfNeeded();
    await shot('merge-order-setting');
    await tab(win, 'Bots').click();
    await makeBot(win, 'Helper');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const settings = win.getByRole('dialog', { name: 'Helper settings' });
    await settings.getByLabel('Merging').selectOption('auto');
    await settings.getByRole('button', { name: 'Save' }).click();
    await settings.waitFor({ state: 'detached' });
    await world!.setGithub((state) => { state.checking = true; });
    await say(win, 'Do both');
    await win.getByRole('button', { name: 'Jobs', exact: true }).click();
    const lines = () => world!.win.getByTestId('bot-jobs').getByTestId('merge-turn').allInnerTexts().then((all) => all.map((line) => line.split(' · ')[0]).sort());
    await expect.poll(lines, soon).toEqual(['1st in line to merge into main', '2nd in line to merge into main']);
    await shot('merge-order');
    const line = async () => (await world!.invoke('bots:snapshot', undefined)).mergeQueue!.waiting.map(({ jobId }) => jobId);
    const order = await line();

    await world!.app.close();
    const saved = async () => JSON.parse(await fs.readFile(path.join(world!.dir, 'data', 'bot-reviews.json'), 'utf8')) as { mergeItems: { jobId: string; at: number }[]; mergeOperations?: { jobId: string; state: string }[] };
    const kept = await saved();
    expect(kept.mergeItems.sort((a, b) => a.at - b.at).map(({ jobId }) => jobId)).toEqual(order);
    expect(kept.mergeOperations).toBeUndefined();
    // Before it starts: otherwise its first look can be over, and the next one takes a minute.
    await world!.setGithub((state) => { state.checking = false; });
    await world!.relaunch({ closed: true });
    await expect.poll(async () => (await jobs()).map(({ mergedBy, ended }) => [mergedBy, ended?.outcome]), { timeout: 120_000 }).toEqual([['bot', 'landed'], ['bot', 'landed']]);
    const { mergeOperations = [] } = await saved();
    expect(mergeOperations, 'each was sent once').toHaveLength(2);
    expect(Object.fromEntries(mergeOperations.map(({ jobId, state }) => [jobId, state]))).toEqual(Object.fromEntries(order.map((id) => [id, 'landed'])));
    expect(git(world!.origin, 'log', '--format=', '--name-only', 'main', '-2').split('\n').filter(Boolean).sort()).toEqual(['icons.ts', 'speed.ts']);
  }, 240_000);

  it('B-07, B-13: merges nothing past a message its job has not answered, whether that waited for a turn or cut one short', async () => {
    const step = () => {
      let answer: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      return { begun: false, answered, answer };
    };
    const orders = { 'Look at the header too': step(), 'Undo the migration first': step(), 'Fix the spacing now': step(), 'Leave the migration in after all': step() };
    const [header, undo, spacing, leave] = Object.values(orders) as [ReturnType<typeof step>, ReturnType<typeof step>, ReturnType<typeof step>, ReturnType<typeof step>];
    const asked: string[] = [];
    const replies: string[] = [];
    await open({
      answer: async (turn) => {
        if (!isBot(turn)) {
          // Its side requests, such as naming the session, carry no tools.
          if (!turn.tools.includes('Bash')) return { text: 'Title' };
          for (const [words, order] of Object.entries(orders).reverse()) {
            if (!turn.prompt.includes(words)) continue;
            order.begun = true;
            await order.answered;
            return { text: `Done: ${words}.` };
          }
          return fix(turn, 'footer.ts', 'fixed', 'Fix the footer');
        }
        if (turn.prompt.endsWith('Fix the footer, please')) return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Fix the footer', brief: 'The footer is broken.' } }] };
        if (turn.prompt.endsWith('Tell it to undo the migration')) return turn.step ? { text: turn.results[0]! } : { calls: [{ tool: 'message_job', args: { job: jobIn(turn.prompt), text: 'Undo the migration first', mode: 'queue' } }] };
        if (turn.prompt.endsWith('Tell it to fix the spacing now')) {
          if (!turn.step) return { calls: [{ tool: 'message_job', args: { job: jobIn(turn.prompt), text: 'Fix the spacing now' } }] };
          replies.push(turn.results[0]!);
          return { text: turn.results[0]! };
        }
        // From here on this bot can't wait to merge.
        if (!header.begun || !turn.prompt.includes('Updates from Vocs Code')) return { text: 'Noted.' };
        if (!turn.step) return { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'Checked.' } }] };
        asked.push(turn.results[0]!);
        return { text: 'Noted.' };
      }
    });
    const bot = await world!.invoke('bots:create', { name: 'Helper', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'auto', proactivity: 'suggest', hours: { from: 0, to: 24 } });
    const chat = bot.chatSessionId!;
    const send = (id: string, text: string, mode: 'now' | 'steer' = 'now') => world!.invoke('sessions:send', { id, input: { text, mode } });
    const idle = (id: string) => expect.poll(async () => (await world!.invoke('sessions:get', { id }))?.status, soon).toMatch(/idle|pr/);
    const merged = async () => (await world!.github()).prs[0]?.state === 'MERGED';
    await send(chat, 'Fix the footer, please');
    await expect.poll(async () => (await jobs())[0]?.pr?.state, soon).toBe('open');
    const session = (await jobs())[0]!.sessionIds[0]!;
    await idle(session);
    await idle(chat);

    await send(session, 'Look at the header too');
    await expect.poll(() => header.begun, soon).toBe(true);
    await send(chat, 'Tell it to undo the migration');
    await expect.poll(async () => (await jobs())[0]?.outbox?.length, soon).toBe(1);
    await idle(chat);
    header.answer();
    // Its model is slow to say its first word, which is all the session has to go by.
    await expect.poll(() => undo.begun, soon).toBe(true);
    await expect.poll(() => asked.length, soon).toBe(1);
    expect(asked[0]).toContain('still working');

    // By default, message_job steers an active turn right away instead of queuing behind it.
    await send(chat, 'Tell it to fix the spacing now');
    await expect.poll(() => replies.length, soon).toBe(1);
    expect(replies[0]).toMatch(/steering/i);
    await expect.poll(() => spacing.begun, soon).toBe(true);
    await expect.poll(async () => (await world!.invoke('sessions:transcript', { id: session })).some((item) => item.kind === 'user' && item.text === 'Fix the spacing now' && item.bot?.kind === 'message'), soon).toBe(true);
    expect(await merged()).toBe(false);

    await send(session, 'Leave the migration in after all', 'steer');
    await expect.poll(() => leave.begun, soon).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(asked, 'the bot has not even heard of a turn that ended').toHaveLength(1);
    expect(await merged()).toBe(false);
    leave.answer();
    await expect.poll(merged, soon).toBe(true);
    await expect.poll(() => asked.at(-1), soon).toContain('Merged.');
    const heard = world!.model.turns.filter((turn) => isBot(turn) && told(turn, 'wrote to it themselves'));
    expect(heard.at(-1)?.prompt).toMatch(/Leave the migration in after all[^]*Done: Leave the migration in after all\./);
  });

  it('B-26 to B-28: chats in messages, with one line while the bot works, a word when you stop it and a sentence when it fails', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      answer: async (turn) => {
        if (!isBot(turn)) return { text: 'Title' };
        if (turn.prompt.endsWith('Does it redraw on focus?')) {
          if (turn.step === 0) return { text: 'I’ll check the sidebar.', calls: trespass(world!.project, 'claude').slice(2) };
          await held;
          return { text: 'Yes, every time the window gets focus.' };
        }
        if (turn.prompt.endsWith('Read all of it')) { await new Promise((resolve) => setTimeout(resolve, 60_000)); return { text: 'Never said.' }; }
        if (turn.prompt.endsWith('Fall over')) throw new Error('scripted failure');
        return { text: 'OK.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    const chat = win.locator('.transcript');
    const said = () => chat.locator('.msg-text, .md, .bot-note, .tool-card, .work-head, .turn-footer, .bot-update').allInnerTexts();
    await say(win, 'Does it redraw on focus?');
    await win.getByTestId('bot-status').getByText('Reading files…').or(win.getByTestId('bot-status').getByText('Thinking…')).waitFor(soon);
    await expect.poll(() => world!.model.turns.some((turn) => isBot(turn) && turn.step === 1), soon).toBe(true);
    expect(await said(), 'the remark is in the line, not in the chat').toEqual(['Does it redraw on focus?']);
    expect(await win.getByTestId('bot-status').count()).toBe(1);
    await shot('chat-working');
    const height = await chat.evaluate((el) => el.querySelector('.bot-status')!.getBoundingClientRect().height);
    release();
    await chat.getByText('Yes, every time the window gets focus.').waitFor(soon);
    await win.getByTestId('bot-status').waitFor({ state: 'detached' });
    expect(await said()).toEqual(['Does it redraw on focus?', 'Yes, every time the window gets focus.']);
    expect(await chat.evaluate((el) => el.querySelector('.bot-status')!.getBoundingClientRect().height), 'its place is kept').toBe(height);

    await say(win, 'Read all of it');
    await expect.poll(() => world!.model.turns.some((turn) => turn.prompt.endsWith('Read all of it')), soon).toBe(true);
    await win.getByTestId('bot-status').waitFor(soon);
    await win.locator('.composer-box textarea').press('Escape');
    await win.getByTestId('bot-stopped').getByText('Stopped', { exact: true }).waitFor(soon);
    await say(win, 'Fall over');
    await win.getByTestId('bot-problem').waitFor(soon);
    await win.getByTestId('bot-status').waitFor({ state: 'detached' });
    expect(await win.getByTestId('bot-problem').count()).toBe(1);
    expect(await win.getByTestId('bot-problem').innerText()).toMatch(/^[A-Z][^{}:]{10,120}\.$/);
    await shot('chat-ended');
    const before = await said();
    await world!.relaunch();
    await world!.win.getByTestId('bot-row').getByText('Ada').click();
    await world!.win.getByTestId('bot-stopped').waitFor(soon);
    expect(await world!.win.locator('.transcript').locator('.msg-text, .md, .bot-note, .tool-card, .work-head, .turn-footer, .bot-update').allInnerTexts(), 'the same after a restart').toEqual(before);
  }, 180_000);

  // Also runs on an installed Pi, with VOCS_CODE_E2E_BOTS_HARNESS=pi.
  it('says that a chat is being compacted and that a message waits, in a bot’s chat and in a session, and hands it over once', async () => {
    let release: () => void = () => undefined;
    const asked: string[] = [];
    const { win, shot, invoke } = await open({
      answer: async (turn) => {
        if (/detailed summary/i.test(turn.prompt)) {
          await new Promise<void>((resolve) => { release = resolve; });
          return { text: '<summary>They talked about the sidebar.</summary>' };
        }
        const line = turn.prompt.split('\n').at(-1)!;
        if (/^(?:One|Two|Three), please$/.test(line)) asked.push(line);
        // Over the limit of a bot's own chat, which is 80% of what this model has room for.
        return { text: `Answer to: ${line}`, inputTokens: isBot(turn) && line === 'Two, please' ? 170_000 : 20_000 };
      }
    });
    const room = 'Making room: summarising older messages. This can take a few minutes.';
    const waits = `${room} Your message will be sent when this is done.`;
    const lines = win.locator('.bot-status-line, .working');
    const compacts = async (name: string) => {
      await lines.filter({ hasText: room }).waitFor(soon);
      expect((await lines.innerText()).trim()).toBe(room);
      await shot(`compacting-${name}`);
      // By Enter: with a harness that counts a manual one as a turn, the button says Steer.
      await win.locator('.composer-box textarea').fill('Three, please');
      await win.locator('.composer-box textarea').press('Enter');
      await lines.filter({ hasText: waits }).waitFor(soon);
      expect(await lines.count()).toBe(1);
      expect(asked).not.toContain('Three, please');
      await shot(`compacting-${name}-waiting`);
    };
    const done = async () => {
      await expect.poll(() => { release(); return asked.at(-1); }, soon).toBe('Three, please');
      await win.getByText('Answer to: Three, please').waitFor(soon);
      await lines.waitFor({ state: 'detached', ...soon });
      expect(asked.splice(0)).toEqual(['One, please', 'Two, please', 'Three, please']);
      expect(await win.locator('.msg-user').filter({ hasText: 'Three, please' }).count()).toBe(1);
    };

    // By itself, once the chat has grown past its limit.
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    for (const text of ['One, please', 'Two, please']) {
      await say(win, text);
      await win.getByText(`Answer to: ${text}`).waitFor(soon);
    }
    await compacts('bot');
    await done();

    // By hand, and opened again while it is under way.
    const session = await invoke('sessions:create', { title: 'Sidebar', config: { harness: 'claude', projectRoot: world!.project, permissionMode: 'ask', useWorktree: false } });
    await tab(win, 'Recent').click();
    await win.locator('.session-row').filter({ hasText: 'Sidebar' }).click();
    for (const text of ['One, please', 'Two, please']) {
      await say(win, text);
      await win.getByText(`Answer to: ${text}`).waitFor(soon);
      await expect.poll(async () => (await invoke('sessions:get', { id: session.id }))?.status, soon).toBe('idle');
    }
    await say(win, '/compact');
    await lines.filter({ hasText: room }).waitFor(soon);
    await tab(win, 'Bots').click();
    await win.getByTestId('bot-row').filter({ hasText: 'Ada' }).click();
    await lines.waitFor({ state: 'detached', ...soon });
    await tab(win, 'Recent').click();
    await win.locator('.session-row').filter({ hasText: 'Sidebar' }).click();
    await compacts('session');
    await done();
  }, 180_000);

  it('answers a question with a picture, in a bot’s chat and in a session, and the model gets to see it', async () => {
    const png = samplePng(320, 200);
    const seen: { prompt: string; images: string[]; results: string[] }[] = [];
    let asking = '';
    const { win, shot } = await open({
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: (turn) => {
        // Pi hands a tool's picture to this API as a message of its own, right after the result.
        const ask = turn.prompt.startsWith('Attached image') ? asking : /Look at the (?:bot|session) footer$/.exec(turn.prompt)?.[0];
        if (!ask) return { text: 'Footer' };
        asking = ask;
        const images = pictures(turn.body.messages);
        if (images.length) { seen.push({ prompt: ask, images, results: turn.results }); return { text: `I can see it. ${ask}.` }; }
        const file = /- (\S.*-image\.png)/.exec(turn.results.join('\n'))?.[1];
        if (file) return { calls: [{ tool: 'Read', args: { file_path: file } }] };
        const question = 'Can you share a redacted screenshot?';
        return { calls: [pi ? { tool: 'ask_user', args: { question } }
          : { tool: 'AskUserQuestion', args: { questions: [{ question, header: 'Screenshot', multiSelect: false, options: [{ label: 'Yes', description: 'I have one.' }, { label: 'No', description: 'I do not.' }] }] } }] };
      }
    });
    const answered = async (place: string, how: 'paste' | 'drop', text?: string) => {
      const card = world!.win.locator('.approval.pending');
      await card.waitFor(soon);
      const answer = card.getByRole('button', { name: 'Answer', exact: true });
      expect(await answer.isDisabled()).toBe(true);
      await give(how === 'paste' ? card.getByLabel('Type an answer') : card, how, png);
      await card.getByAltText('footer.png').waitFor();
      expect(await world!.win.locator('.composer .attachment').count(), 'the card kept it').toBe(0);
      if (text) await card.getByLabel('Type an answer').fill(text);
      for (const uiMode of ['zen', 'standard'] as const) {
        await world!.invoke('settings:update', { uiMode });
        await world!.win.waitForFunction((mode) => document.documentElement.dataset.ui === mode, uiMode);
        await shot(`answer-image-${place}-${uiMode}-before`);
      }
      await answer.click();
      await world!.win.getByText(`I can see it. Look at the ${place} footer.`).waitFor(soon);
      await saved(place);
      for (const uiMode of ['zen', 'standard'] as const) {
        await world!.invoke('settings:update', { uiMode });
        await world!.win.waitForFunction((mode) => document.documentElement.dataset.ui === mode, uiMode);
        await shot(`answer-image-${place}-${uiMode}-after`);
      }
    };
    const saved = async (place: string) => {
      const card = world!.win.locator('.approval.decided');
      await expect.poll(() => card.getByAltText('footer.png').evaluate((img: HTMLImageElement) => img.naturalWidth).catch(() => 0), { ...soon, message: `${place}: the answered card shows it` }).toBeGreaterThan(0);
    };

    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    await say(win, 'Look at the bot footer');
    await answered('bot', 'paste');

    // Asking first is the strictest tier that can still work: opening the picture must not need a second approval.
    const session = await world!.invoke('sessions:create', { config: { harness: pi ? 'pi' : 'claude', projectRoot: world!.project, useWorktree: false, permissionMode: 'ask' }, title: 'Footer check' });
    await tab(win, 'Recent').click();
    await win.getByTestId('session-row').filter({ hasText: 'Footer check' }).click();
    await say(win, 'Look at the session footer');
    await answered('session', 'drop', 'The left one.');

    for (const place of ['bot', 'session']) {
      const got = seen.find((entry) => entry.prompt === `Look at the ${place} footer`)!;
      expect(got.images, `${place}: exactly the picture, once`).toEqual([png.toString('base64')]);
    }
    const items = await world!.invoke('sessions:transcript', { id: session.id });
    const approvals = items.filter((item) => item.kind === 'approval');
    expect(approvals, 'one question, no extra approval').toHaveLength(1);
    expect(approvals[0]).toMatchObject({ decision: { optionId: 'allow', answers: { [pi ? 'answer' : '0']: 'The left one.' }, images: [{ name: 'footer.png', mimeType: 'image/png' }] } });
    expect(JSON.stringify(approvals), 'the transcript holds a reference, not the bytes').not.toContain(png.toString('base64').slice(0, 60));

    await world!.relaunch();
    await tab(world!.win, 'Recent').click();
    await world!.win.getByTestId('session-row').filter({ hasText: 'Footer check' }).click();
    await saved('after a restart');
  }, 240_000);

  it('B-05, B-26: says what the bot is doing above the jobs it has running, without saying it twice', async () => {
    const gates = { reply: () => undefined as void, job: () => undefined as void };
    const reply = new Promise<void>((resolve) => { gates.reply = resolve; });
    const work = new Promise<void>((resolve) => { gates.job = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Find out why it flickers')) return { text: 'Title' };
          await work;
          return { text: 'Nothing to change.' };
        }
        if (!turn.prompt.endsWith('Fix the flicker')) return { text: 'OK.' };
        if (turn.step === 0) return { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why it flickers.' } }] };
        await reply;
        return { text: 'On it. I’ll be back with the result.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    await say(win, 'Fix the flicker');
    const [line, strip] = [win.getByTestId('bot-status'), win.getByTestId('ongoing-job')];
    await strip.and(win.locator('[data-status="working"]')).waitFor(soon);
    await line.getByText('Thinking…').waitFor(soon);
    expect(await win.getByText(/Starting a job|Background|running/i).and(win.locator('.transcript *')).count(), 'the job is told of in one place').toBe(0);
    const box = async (name: string) => (await win.locator(name).boundingBox())!;
    const [status, jobsBox, composer] = [await box('.bot-status'), await box('.ongoing-jobs'), await box('.composer')];
    expect(status.y + status.height).toBeLessThanOrEqual(jobsBox.y);
    expect(jobsBox.y + jobsBox.height).toBeLessThanOrEqual(composer.y);
    await shot('chat-job-working');
    gates.reply();
    await win.getByText('On it. I’ll be back with the result.').waitFor(soon);
    await line.waitFor({ state: 'detached' });
    expect(await strip.getAttribute('data-status'), 'the bot is done, its job is not').toBe('working');
    expect((await box('.ongoing-jobs')).y + (await box('.ongoing-jobs')).height, 'still followed to the end').toBeLessThanOrEqual((await box('.composer')).y);
    await shot('chat-job-idle');
    gates.job();
  }, 120_000);

  it('B-33: says on the card, above the composer and in the sidebar that a job’s command runs on in the background', async () => {
    const title = 'Draw the picture sheets';
    const { win, shot } = await open({
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Draw all of them')) return { text: 'Title' };
          return turn.step ? { text: 'The drawing is under way.' } : { calls: [{ tool: 'Bash', args: { description: 'Draw 80 picture sheets', command: `node -e "setTimeout(process.exit, 300000); setInterval(() => { const end = Date.now() + 300; while (Date.now() < end); }, 3000)"`, run_in_background: true } }] };
        }
        if (!turn.prompt.endsWith('Draw them')) return { text: 'OK.' };
        return turn.step ? { text: 'It is drawing.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title, brief: 'Draw all of them.' } }] };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    await say(win, 'Draw them');
    const places = [win.locator('.transcript').getByTestId('bot-job'), win.getByTestId('ongoing-job'), win.getByTestId('bot-job-row')];
    for (const place of places) await place.and(win.locator('[data-status="background"]')).waitFor(soon);
    const [card, strip, row] = places as [typeof places[0], typeof places[0], typeof places[0]];
    // It says nothing, but it uses the processor, and that is activity.
    const activeAt = async () => (await jobs())[0]?.live?.activeAt ?? 0;
    const quiet = await activeAt();
    await expect.poll(activeAt, { timeout: 90_000, interval: 1000 }).toBeGreaterThan(quiet + 15_000);
    // The next minute draws itself: nothing in the app changes meanwhile.
    for (const place of places) await place.getByText(/^In background · [12]m$/).waitFor({ timeout: 80_000 });
    const detail = /Working in the background · [12]m · Draw 80 picture sheets.* · last activity (?:just now|\dm ago)/;
    expect(await card.textContent()).toMatch(detail);
    expect(await strip.textContent()).toMatch(detail);
    expect(await row.getAttribute('title')).toMatch(detail);
    for (const theme of ['light', 'dark'] as const) {
      await world!.invoke('settings:update', { theme });
      await win.locator('.composer-box').hover();
      await shot(`background-${theme}`);
    }
    await strip.getByRole('button', { name: 'Stop', exact: true }).click();
    for (const place of places) await place.getByText('Waits for you', { exact: true }).waitFor(soon);
    expect(await strip.textContent()).toContain('Stopped. Write to the bot to carry on.');
    await shot('background-stopped');
  }, 240_000);

  it('B-64: says that the bot holds a job and why, in every list, and waits for the user again once nobody holds it', async () => {
    const title = 'Move the settings page';
    const why = 'waits until the sidebar change has landed';
    const { win, shot } = await open({
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: (turn) => {
        if (!isBot(turn)) return { text: turn.prompt.includes('Move it') ? 'The page is ready to move.' : 'Moved.' };
        if (turn.prompt.endsWith('Move the page')) return turn.step ? { text: 'It is on its way.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title, brief: 'Move it.' } }] };
        if (turn.prompt.endsWith('Wait for the sidebar')) {
          return turn.step === 0 ? { calls: [{ tool: 'list_jobs', args: {} }] } : turn.step === 1 ? { calls: [{ tool: 'message_job', args: { job: jobIn(turn.results.join(' ')), hold: why } }] } : { text: 'I will go on with it once the sidebar change is in.' };
        }
        if (turn.prompt.endsWith('It is in')) {
          return turn.step === 0 ? { calls: [{ tool: 'list_jobs', args: {} }] } : turn.step === 1 ? { calls: [{ tool: 'message_job', args: { job: jobIn(turn.results.join(' ')), text: 'Go on now.' } }] } : { text: 'It goes on.' };
        }
        return { text: 'OK.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    await say(win, 'Move the page');
    const places = [win.locator('.transcript').getByTestId('bot-job'), win.getByTestId('ongoing-job'), win.getByTestId('bot-job-row')];
    for (const place of places) await place.getByText('Waits for you', { exact: true }).waitFor(soon);
    await say(win, 'Wait for the sidebar');
    for (const place of places) await place.getByText('On hold', { exact: true }).waitFor(soon);
    await win.getByText('I will go on with it once the sidebar change is in.').waitFor(soon);
    for (const place of places.slice(0, 2)) expect(await place.textContent()).toContain(`On hold by the bot: ${why}`);
    expect(await places[2]!.getAttribute('title')).toContain(`On hold by the bot: ${why}`);
    expect(await win.getByTestId('ongoing-jobs').getAttribute('data-needs')).toBeNull();
    for (const theme of ['light', 'dark'] as const) {
      await world!.invoke('settings:update', { theme });
      await win.locator('.composer-box').hover();
      await shot(`on-hold-${theme}`);
    }
    await say(win, 'It is in');
    await expect.poll(async () => (await jobs())[0]?.hold, soon).toBeUndefined();
    for (const place of places) await place.getByText('Waits for you', { exact: true }).waitFor(soon);
  }, 180_000);

  it('B-52: Stop ends what a job started in the background, with its children, and leaves the same program of yours alone', async () => {
    const work = `const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setTimeout(process.exit, 300000)'], { stdio: 'ignore' });
      writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid])); setTimeout(process.exit, 300000);`;
    const pids = (name: string) => path.join(world!.dir, `${name}.json`);
    const { win, shot } = await open({
      files: { 'work.cjs': work },
      ...(pi ? { harness: 'pi' as const } : {}),
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Start the server')) return { text: 'Title' };
          const command = `node work.cjs '${pids('job').replaceAll('\\', '/')}'`;
          if (!turn.step) return { calls: [pi ? { tool: 'bash', args: { command: `${command} > /dev/null 2>&1 &` } } : { tool: 'Bash', args: { description: 'Start the server', command, run_in_background: true } }] };
          return { text: 'It is up.' };
        }
        if (!turn.prompt.endsWith('Serve it')) return { text: 'OK.' };
        return turn.step ? { text: 'It is starting.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Serve the pages', brief: 'Start the server.' } }] };
      }
    });
    const read = async (name: string): Promise<number[]> => JSON.parse(await fs.readFile(pids(name), 'utf8').catch(() => '[]')) as number[];
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const mine = spawn(process.execPath, [path.join(world!.project, 'work.cjs'), pids('mine')], { stdio: 'ignore' });
    try {
      await makeBot(win, 'Ada');
      await say(win, 'Serve it');
      await expect.poll(async () => (await read('job')).filter(alive).length, soon).toBe(2);
      await expect.poll(async () => (await read('mine')).filter(alive).length, soon).toBe(2);
      const strip = win.getByTestId('ongoing-job');
      if (pi) {
        // Pi says nothing of it, so the app names what it sees in its look once a minute: the command, and never Pi itself.
        await strip.getByText(/Still running: work\.cjs/).waitFor({ timeout: 80_000 });
        const left = (await jobs())[0]?.live?.left ?? [];
        expect(left.join('\n')).toContain('work.cjs');
        expect(left.join('\n')).not.toMatch(/--mode rpc|^pi\b/im);
      } else await strip.and(win.locator('[data-status="background"]')).waitFor(soon);
      const from = performance.now();
      await strip.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect.poll(async () => (await read('job')).filter(alive), { ...soon, interval: 25 }).toEqual([]);
      console.log(`Stop ended it ${Math.round(performance.now() - from)} ms after the click`);
      await strip.getByText(/Stopped\. Write to the bot to carry on\./).waitFor(soon);
      expect(await strip.textContent()).not.toContain('till running');
      expect((await read('mine')).map(alive), 'yours runs on').toEqual([true, true]);
      await shot('stopped-nothing-left');
    } finally {
      for (const pid of [mine.pid!, ...await read('mine'), ...await read('job')]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }, 180_000);

  it('B-37: waits out a usage limit across a restart, then the job goes on where it was and the bot hears once', async () => {
    let limited = false;
    const reset = new Date(Date.now() + 2 * 3_600_000).toLocaleTimeString('en-US', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, '').toLowerCase();
    const refuse = () => { throw new Error(pi ? 'You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.' : `You've hit your 5-hour limit · resets ${reset} (Asia/Singapore) · out of usage credits`); };
    const shell = pi ? 'bash' : 'Bash';
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      ...(pi ? { harness: 'pi' as const } : {}),
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.tools.includes(shell)) return { text: 'Title' };
          // Claude Code puts what it is told after a refusal into the same message as the last result.
          const carriesOn = 'usage limit was reached';
          if (JSON.stringify(turn.body.messages).includes(carriesOn)) return ![turn.step ? '' : turn.prompt, ...turn.results].join(' ').includes(carriesOn) ? { text: 'It was committed already, so I only checked it. All done.' } : { calls: [{ tool: shell, args: { description: 'See what is done', command: 'git log --oneline -1' } }] };
          if (!turn.step) return { text: 'Found it.', calls: [{ tool: shell, args: { description: 'Fix it', command: "printf 'export const redrawOnFocus = false;\\n' > sidebar.ts && git commit -qam 'Stop the redraw'" } }] };
          limited = true;
          return refuse();
        }
        if (limited) return refuse();
        if (turn.prompt.endsWith('Fix the flicker')) return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why it flickers.' } }] };
        return { text: 'The flicker is fixed. Sorry for the wait.' };
      }
    });
    await makeBot(win, 'Ada');
    await say(win, 'Fix the flicker');
    await win.getByTestId('ongoing-job').and(win.locator('[data-status="paused"]')).waitFor(soon);
    await say(win, 'How is it going?');
    await win.getByTestId('bot-paused').waitFor(soon);
    await win.getByTestId('bot-limit').waitFor(soon);
    const text = /Paused: usage limit · continues at \d/;
    for (const place of ['bot-limit', 'ongoing-job', 'bot-job']) expect(await win.getByTestId(place).first().textContent(), place).toMatch(text);
    expect(await win.getByTestId('bot-row').textContent()).toMatch(/Paused until \d/);
    expect(await win.getByTestId('bot-paused').count(), 'said once, and not as a problem').toBe(1);
    expect(await win.getByTestId('bot-problem').count()).toBe(0);
    expect(await win.getByTestId('bot-row').getAttribute('data-status')).toBe('idle');
    await shot('limit-light');
    await world!.invoke('settings:update', { theme: 'dark' });
    await win.locator('html[data-theme="dark"]').waitFor();
    await shot('limit-dark');
    const [before] = await jobs();
    const asked = world!.model.turns.length;

    // The reset passes while the app is closed.
    await world!.app.close();
    limited = false;
    const file = path.join(world!.dir, 'data', BOT_STORE_FILENAME);
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { pauses: { resetsAt: number; nextAt: number }[] };
    expect(saved.pauses).toHaveLength(1);
    expect(world!.model.turns.length, 'nothing was tried in between').toBe(asked);
    for (const pause of saved.pauses) { pause.resetsAt = Date.now() - 120_000; pause.nextAt = Date.now() - 60_000; }
    await fs.writeFile(file, JSON.stringify(saved));
    await world!.relaunch({ closed: true });
    // Its turn comes some seconds after the job's.
    await expect.poll(async () => (await jobs())[0]?.paused, soon).toBeUndefined();
    await world!.win.getByText('The flicker is fixed. Sorry for the wait.').waitFor({ timeout: 90_000 });
    const [after] = await jobs();
    expect(after).toMatchObject({ sessionIds: before!.sessionIds, worktree: before!.worktree, autoTurns: 0, checkFailures: 0 });
    expect(git(after!.worktree!.path, 'log', '--oneline', 'main..HEAD').split('\n'), 'nothing was done twice').toHaveLength(1);
    const told = world!.model.turns.slice(asked).filter(isBot);
    expect(new Set(told.map((turn) => turn.prompt)).size).toBe(1);
    const update = told[0]!.prompt.slice(told[0]!.prompt.indexOf('Updates from Vocs Code'));
    for (const news of ['How is it going?', 'I only checked it. All done.']) expect(update.split(news), news).toHaveLength(2);
    await world!.win.getByTestId('bot-limit').waitFor({ state: 'detached' });
    await world!.win.screenshot({ path: path.join(shots, 'bots-limit-over.png') });
  }, 240_000);

  it('B-35, B-37: a paused job whose command runs on says both, is never called stuck, and goes on after the reset', async () => {
    const title = 'Draw the picture sheets';
    const reset = new Date(Date.now() + 2 * 3_600_000).toLocaleTimeString('en-US', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, '').toLowerCase();
    let limited = false;
    const { win, shot } = await open({
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.tools.includes('Bash')) return { text: 'Title' };
          if (JSON.stringify(turn.body.messages).includes('usage limit was reached')) return { text: 'All sheets are drawn.' };
          if (!turn.step) return { text: 'Starting.', calls: [{ tool: 'Bash', args: { description: 'Draw 80 picture sheets', command: 'node -e "setTimeout(process.exit, 3600000)"', run_in_background: true } }] };
          limited = true;
          throw new Error(`You've hit your 5-hour limit · resets ${reset} (Asia/Singapore) · out of usage credits`);
        }
        if (!turn.prompt.endsWith('Draw them')) return { text: 'They are drawn.' };
        return turn.step ? { text: 'It is drawing.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title, brief: 'Draw all of them.' } }] };
      }
    });
    /** The clock of the whole app, not only of the bots. */
    const forward = async (ms: number) => {
      await world!.app.evaluate((_electron, by) => { const now = Date.now.bind(Date); Date.now = () => now() + by; }, ms);
      await win.evaluate((by) => { const now = Date.now.bind(Date); Date.now = () => now() + by; }, ms);
    };
    await makeBot(win, 'Ada');
    await say(win, 'Draw them');
    const places = [win.locator('.transcript').getByTestId('bot-job'), win.getByTestId('ongoing-job'), win.getByTestId('bot-job-row')];
    await expect.poll(() => limited, soon).toBe(true);
    const both = /Paused: usage limit · continues at \d.* · Working in the background.* · Draw 80 picture sheets/;
    // While its command is young its agent may still wait for that. It says what runs, and that it is paused.
    for (const place of places) await place.and(win.locator('[data-status="background"]')).waitFor(soon);
    for (const place of places.slice(0, 2)) await expect.poll(() => place.textContent(), soon).toMatch(both);
    await forward(4 * 60_000);
    for (const place of places) await place.and(win.locator('[data-status="paused"]')).waitFor({ timeout: 80_000 });
    for (const place of places.slice(0, 2)) expect(await place.textContent()).toMatch(both);
    expect(await places[2]!.getAttribute('title')).toMatch(both);
    for (const theme of ['light', 'dark'] as const) {
      await world!.invoke('settings:update', { theme });
      await win.locator('.composer-box').hover();
      await shot(`limit-background-${theme}`);
    }
    const [before] = await jobs();
    expect(before).toMatchObject({ paused: { sessions: before!.sessionIds } });
    expect(before!.live?.stuck).toBeUndefined();
    await forward(2 * 3_600_000);
    await expect.poll(async () => (await jobs())[0]?.paused, { timeout: 90_000 }).toBeUndefined();
    await win.getByText('They are drawn.').waitFor({ timeout: 90_000 });
    const [after] = await jobs();
    expect(after).toMatchObject({ sessionIds: before!.sessionIds, worktree: before!.worktree, autoTurns: 0 });
    expect(await win.getByText(/stuck/i).count()).toBe(0);
    expect(world!.model.turns.filter((turn) => isBot(turn) && turn.prompt.includes('The app noticed this by itself'))).toEqual([]);
  }, 300_000);

  it('B-29: shows every bot’s jobs under it, opens them, and remembers what is folded', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let answer: () => void = () => undefined;
    const thought = new Promise<void>((resolve) => { answer = resolve; });
    const [flicker, icons, slow, updater, risky] = ['Stop the sidebar flicker when the window gets focus', 'Cache the toolbar icons', 'Speed up the slowest test', 'Rewrite the updater', 'Try another framework'] as const;
    const [link, footer, compare] = ['Fix the broken pricing link', 'Redraw the footer', 'Compare image libraries'] as const;
    const { win, shot } = await open({
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots', windowBounds: { width: 1280, height: 820 } },
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.tools.includes('Bash')) return { text: 'Title' };
          const title = [flicker, icons, link, compare].find((name) => turn.prompt.includes(`Do this: ${name}`));
          if (title) return fix(turn, `${title.split(' ')[0]!.toLowerCase()}.ts`, 'export {};', title);
          if (turn.prompt.includes(risky)) return { text: 'It is not worth it.' };
          await held;
          return { text: 'Done.' };
        }
        const order = /Start: (.+)$/.exec(turn.prompt)?.[1]?.split(' | ');
        if (order) return turn.step ? { text: 'On it.' } : { calls: order.map((title) => ({ tool: 'start_job', args: { project: 'desktop', title, brief: `Do this: ${title}` } })) };
        if (turn.prompt.endsWith('What comes first?')) { await thought; return { text: 'The flicker, once you say so.' }; }
        const next = /Then (job_[a-f0-9]{6}): (.+)$/.exec(turn.prompt);
        if (next) return turn.step ? { text: 'It is next.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: next[2], brief: `Do this: ${next[2]}`, after: next[1] } }] };
        // One message may tell of several jobs: this is the id beside this title.
        const ready = new RegExp(`(job_[a-f0-9]{6})[ ·"]+${flicker}`).exec(turn.prompt)?.[1];
        if (ready && told(turn, 'github.com') && !turn.step) return { calls: [{ tool: 'request_merge', args: { job: ready, summary: 'No more redraws.' } }] };
        return { text: 'Noted.' };
      }
    });
    const create = async (name: string, color: 'blue' | 'violet' | 'green', permissionMode: 'full-auto' | 'ask' = 'full-auto') =>
      (await world!.invoke('bots:create', { name, role: '', color, harness: 'claude', projects: 'all', permissionMode, merge: 'ask', proactivity: 'jobs', hours: { from: 0, to: 24 } })).chatSessionId!;
    const send = (id: string, text: string) => world!.invoke('sessions:send', { id, input: { text, mode: 'now' } });
    const called = async (title: string) => (await jobs()).find((job) => job.title === title);
    const tree = win.getByRole('tree', { name: 'Bots and their jobs' });
    const row = (name: string) => tree.getByRole('treeitem', { name: new RegExp(`^${name},`) });
    const says = (title: string, state: string) => row(title).getByText(state, { exact: true }).waitFor(soon);
    const [research, website, desktop] = [await create('Research', 'green', 'ask'), await create('Website', 'violet', 'ask'), await create('Desktop Dev', 'blue')];

    await send(research, `Start: ${compare}`);
    await says(compare, 'Needs you');
    await row('Research').getByTestId('bot-fold').click();
    await row(compare).waitFor({ state: 'detached' });
    expect(await row('Research').getAttribute('aria-label')).toContain(`Needs you: ${compare}`);
    await row('Research').getByTitle('1 waiting for you').waitFor();

    await send(desktop, `Start: ${flicker} | ${risky}`);
    await says(flicker, 'Ready to merge');
    await says(risky, 'Waits for you');
    await world!.invoke('bots:job', { id: (await called(risky))!.id, action: 'drop' });
    await row(risky).waitFor({ state: 'detached', timeout: soon.timeout });
    await world!.setGithub((state) => { state.checking = true; });
    await send(desktop, `Start: ${icons} | ${slow}`);
    await says(icons, 'Checks running');
    await says(slow, 'Working');
    await expect.poll(async () => (await world!.invoke('sessions:get', { id: desktop }))?.status, soon).toMatch(/idle|pr/);
    await send(desktop, `Then ${(await called(slow))!.id}: ${updater}`);
    await says(updater, 'Queued');
    await send(website, `Start: ${footer}`);
    await says(footer, 'Working');
    await send(website, `Start: ${link}`);
    await says(link, 'Needs you');

    const rows = () => tree.getByRole('treeitem').evaluateAll((items) => items.map((item) => `${item.getAttribute('aria-level')} ${item.querySelector('.session-label-name, .bot-job-title')!.textContent}`));
    // The pointer still lies where it folded Research; once it rests, the list settles.
    await expect.poll(rows, soon).toEqual(['1 Website', `2 ${link}`, `2 ${footer}`, '1 Desktop Dev', `2 ${flicker}`, `2 ${updater}`, ...(await jobs()).filter((job) => [icons, slow].includes(job.title as typeof icons)).sort((a, b) => b.createdAt - a.createdAt).map((job) => `2 ${job.title}`), '2 Ended', '1 Research']);

    // A job opens its own session and is the one selected row.
    await row(icons).click();
    await win.getByTitle('Back to Desktop Dev').waitFor();
    const selected = () => tree.locator('[aria-selected="true"]').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')));
    expect(await selected()).toEqual([`${icons}, Checks running`]);
    await win.locator('.composer-box').hover();
    await shot('tree-light');
    // One that waits for its turn has none, and leads to its bot.
    await row(updater).click();
    await win.getByTestId('session-title').and(win.getByText('Desktop Dev', { exact: true })).waitFor();
    // In its chat the strip above the composer lists the same jobs in the same states, and opens the same session.
    const strip = win.getByTestId('ongoing-job');
    await strip.first().waitFor();
    const states = (list: typeof strip, title: string, state: string): Promise<Record<string, (string | null | undefined)[]>> => list.evaluateAll((items, [name, word]) =>
      Object.fromEntries(items.map((item) => [item.querySelector(name)!.textContent, [(item as HTMLElement).dataset.status, item.querySelector(word)!.textContent]])), [title, state] as const);
    const above = await states(strip, '.ongoing-desc', '.bot-pill');
    expect(above).toEqual({ [flicker]: ['needs-you', 'Ready to merge'], [updater]: ['queued', 'Queued'], [slow]: ['working', 'Working'], [icons]: ['review', 'Checks running'] });
    const beside = await states(tree.getByTestId('bot-job-row'), '.bot-job-title', '.bot-job-state');
    expect(beside).toMatchObject(above);
    // The bot's own line stands between its chat and its jobs, and its chat stays plain until you ask for the details.
    await say(win, 'What comes first?');
    const line = win.getByTestId('bot-status');
    await line.getByText('Thinking…').waitFor(soon);
    expect(await states(strip, '.ongoing-desc', '.bot-pill'), 'its jobs stand where they stood').toEqual(above);
    expect(await states(tree.getByTestId('bot-job-row'), '.bot-job-title', '.bot-job-state')).toMatchObject(above);
    // Both at one moment: the chat scrolls on when the merge above the message box grows.
    const [statusBottom, jobsTop] = await line.evaluate((el) => [el.getBoundingClientRect().bottom, document.querySelector('[data-testid="ongoing-jobs"]')!.getBoundingClientRect().top] as const);
    expect(statusBottom).toBeLessThanOrEqual(jobsTop);
    await shot('tree-strip-chat');
    answer();
    await win.locator('.transcript').getByText('The flicker, once you say so.').waitFor(soon);
    await line.waitFor({ state: 'detached' });
    const steps = win.locator('.transcript').locator('.tool-card, .work-head, .turn-footer');
    expect(await steps.count()).toBe(0);
    await win.getByRole('button', { name: 'Show details' }).click();
    await expect.poll(() => steps.count()).toBeGreaterThan(0);
    expect(await states(strip, '.ongoing-desc', '.bot-pill')).toEqual(above);
    await win.getByRole('button', { name: 'Hide details' }).click();
    await expect.poll(() => steps.count()).toBe(0);
    const inStrip = strip.filter({ hasText: icons });
    await inStrip.getByRole('button', { expanded: false }).click();
    await inStrip.getByRole('button', { name: 'Open session' }).click();
    await win.getByTitle('Back to Desktop Dev').waitFor();
    expect(await selected()).toEqual([`${icons}, Checks running`]);
    const fromStrip = await win.getByTestId('session-title').textContent();
    await row('Desktop Dev').click();
    await strip.first().waitFor();
    await row(icons).click();
    await win.getByTitle('Back to Desktop Dev').waitFor();
    expect(await win.getByTestId('session-title').textContent()).toBe(fromStrip);
    // An ended one opens from the archive.
    await tree.getByTestId('bot-ended').click();
    await row(risky).click();
    await win.getByTitle('Back to Desktop Dev').waitFor();
    await win.locator('.transcript').getByText('It is not worth it.').waitFor();
    expect(await selected()).toEqual([`${risky}, Dropped`]);
    await shot('tree-ended');
    await tree.getByTestId('bot-ended').click();

    // The keyboard: arrows inside the tree, Ctrl+Arrow from anywhere.
    await row(flicker).click();
    await row(flicker).focus();
    await win.keyboard.press('ArrowUp');
    expect(await win.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toContain('Desktop Dev');
    await win.locator('.composer-box textarea').focus();
    await win.keyboard.press('Control+ArrowUp');
    await expect.poll(async () => (await selected())[0]).toContain('Desktop Dev');
    await win.keyboard.press('Control+ArrowDown');
    await expect.poll(selected).toEqual([`${flicker}, Ready to merge, Needs you`]);

    for (const [name, settings, width] of [['tree-dark', { theme: 'dark' }, 280], ['tree-narrow', {}, 200], ['tree-zen', { uiMode: 'zen' }, 280], ['tree-zen-narrow', {}, 200]] as const) {
      await world!.invoke('settings:update', { ...settings, sidebarWidth: width });
      await (name.startsWith('tree-zen') ? win.locator('.sidebar') : win.locator('.composer-box')).hover();
      await win.locator('.sidebar').evaluate((side) => Promise.all(side.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished)));
      const clipped = await tree.getByTestId('bot-job-row').evaluateAll((items) => items.filter((item) => {
        const [title, state] = ['.bot-job-title', '.bot-job-state'].map((part) => item.querySelector(part)!.getBoundingClientRect());
        const mark = item.querySelector('.bot-job-mark')!.getBoundingClientRect();
        return title!.width < 60 || title!.left < mark.right || state!.left < mark.right || state!.right > item.getBoundingClientRect().right;
      }).length);
      expect(clipped, `${name}: every title is readable and every state is whole`).toBe(0);
      await shot(name);
    }
    await win.locator('.composer-box').hover();
    await win.locator('.sidebar').evaluate((side) => Promise.all(side.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished)));
    await shot('tree-rail');
    await world!.invoke('settings:update', { uiMode: 'standard', theme: 'light' });

    await world!.relaunch();
    const again = world!.win.getByRole('tree', { name: 'Bots and their jobs' });
    await again.getByRole('treeitem', { name: new RegExp(`^${flicker},`) }).waitFor();
    expect(await again.getByRole('treeitem', { name: /^Research,/ }).getAttribute('aria-expanded')).toBe('false');
    release();
    for (const name of ['Recent', 'Projects']) {
      await tab(world!.win, name).click();
      await expect.poll(() => tab(world!.win, name).getAttribute('aria-pressed')).toBe('true');
      expect(await world!.win.getByTestId('session-row').count()).toBe(0);
    }
  }, 240_000);

  it('B-47: puts a bot’s chat and its jobs beside a session, from the Bots list, and a fresh conversation where the old one was', async () => {
    const task = 'Cache the toolbar icons';
    const { win, shot } = await open({
      settings: { uiMode: 'standard', theme: 'light', sidebarView: 'bots' },
      answer: (turn) => {
        if (!isBot(turn)) return { text: turn.prompt.includes(`Do this: ${task}`) ? 'The icons are cached now.' : 'Here are the release notes.' };
        if (turn.prompt.endsWith(`Start: ${task}`)) return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: task, brief: `Do this: ${task}` } }] };
        return { text: 'Noted.' };
      }
    });
    await win.setViewportSize({ width: 1600, height: 900 });
    const send = (id: string, text: string) => world!.invoke('sessions:send', { id, input: { text, mode: 'now' } });
    const notes = await world!.invoke('sessions:create', { title: 'Release notes', config: { harness: 'claude', projectRoot: world!.project, permissionMode: 'ask' } });
    const { chatSessionId } = await world!.invoke('bots:create', { name: 'Desktop Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'jobs', hours: { from: 0, to: 24 } });
    await send(notes.id, 'Write the release notes');
    await send(chatSessionId!, `Start: ${task}`);
    const tree = win.getByRole('tree', { name: 'Bots and their jobs' });
    const row = (name: string) => tree.getByRole('treeitem', { name: new RegExp(`^${name},`) });
    await row(task).waitFor(soon);
    await expect.poll(async () => (await jobs())[0]?.sessionIds.length, soon).toBe(1);
    const work = (await jobs())[0]!.sessionIds[0]!;
    await tab(win, 'Recent').click();
    await win.locator(`.session-row[data-session-id="${notes.id}"]`).click();
    await win.locator('.transcript').getByText('Here are the release notes.').waitFor(soon);
    await tab(win, 'Bots').click();

    const pane = (at: number) => win.getByTestId('session-pane').nth(at);
    const shown = () => win.getByTestId('session-pane').getByTestId('session-title').allTextContents();
    const marked = () => tree.locator('.in-pane').evaluateAll((items) => items.map((item) => item.getAttribute('data-session-id')));
    /** A real drag with the mouse, held over the pane until it says where the session would go. */
    const drag = async (name: string, at: number, x: number, zone: string) => {
      await row(name).hover();
      await win.mouse.down();
      const box = (await pane(at).boundingBox())!;
      const to = [box.x + box.width * x, box.y + box.height / 2] as const;
      await win.mouse.move(to[0] - 30, to[1], { steps: 6 });
      await win.mouse.move(...to, { steps: 4 });
      await pane(at).locator(`.pane-drop-${zone}`).waitFor();
      if (zone === 'right') await shot('split-drag');
      await win.mouse.up();
      await pane(at).locator('.pane-drop').waitFor({ state: 'detached' });
    };
    await drag('Desktop Dev', 0, 0.95, 'right');
    await expect.poll(shown, soon).toEqual([expect.stringContaining('Release notes'), 'Desktop Dev']);
    await pane(1).getByText('On it.', { exact: true }).waitFor(soon);
    expect(await marked(), 'the active one has its own marker').toEqual([]);
    await pane(0).locator('.transcript').click();
    await expect.poll(marked).toEqual([chatSessionId]);
    await win.locator('.composer-box').first().hover();
    await shot('split-standard');

    // Dropped on the other pane it changes places; a job takes the pane it is dropped on.
    await drag('Desktop Dev', 0, 0.5, 'center');
    await expect.poll(shown).toEqual(['Desktop Dev', expect.stringContaining('Release notes')]);
    await drag(task, 1, 0.5, 'center');
    await expect.poll(async () => (await shown())[0]).toBe('Desktop Dev');
    await pane(1).getByText('The icons are cached now.').waitFor(soon);
    await pane(0).locator('.transcript').click();
    await expect.poll(marked).toEqual([work]);

    // The menu and the key do it without a drag.
    await pane(0).getByRole('button', { name: 'Close pane' }).click();
    await expect.poll(() => win.getByTestId('session-pane').count()).toBe(1);
    await row('Desktop Dev').click({ button: 'right' });
    await win.getByRole('menuitem', { name: /Open to the side/ }).click();
    await expect.poll(async () => (await shown())[1]).toBe('Desktop Dev');
    await pane(0).locator('.transcript').click();
    await row(task).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await expect.poll(async () => (await shown())[0], { message: 'the one on the left moves to the right' }).toBe('Desktop Dev');
    await tab(win, 'Recent').click();
    await win.locator(`.session-row[data-session-id="${notes.id}"]`).click();
    await expect.poll(shown).toEqual(['Desktop Dev', expect.stringContaining('Release notes')]);
    await tab(win, 'Bots').click();
    await expect.poll(marked).toEqual([chatSessionId]);

    await world!.invoke('settings:update', { uiMode: 'zen' });
    await win.locator('html[data-ui="zen"]').waitFor();
    await tree.hover();
    await win.locator('.sidebar').evaluate((side) => Promise.all(side.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished)));
    expect(await tree.locator('.in-pane').evaluate((item) => getComputedStyle(item).boxShadow), 'Zen marks it too').toContain('inset');
    await shot('split-zen-list');
    await win.locator('.composer-box').first().hover();
    await win.locator('.sidebar').evaluate((side) => Promise.all(side.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished)));
    await shot('split-zen');
    await world!.invoke('settings:update', { uiMode: 'standard' });
    await win.locator('html[data-ui="zen"]').waitFor({ state: 'detached' });

    // A fresh conversation takes the pane of the old one, at the size it had.
    const divider = (await win.locator('.pane-divider').boundingBox())!;
    await win.mouse.move(divider.x + divider.width / 2, divider.y + 200);
    await win.mouse.down();
    await win.mouse.move(divider.x + 80, divider.y + 200, { steps: 6 });
    await win.mouse.up();
    await pane(0).locator('.transcript').click();
    await win.getByRole('button', { name: 'Memory', exact: true }).click();
    const width = (await pane(0).boundingBox())!.width;
    await win.getByRole('button', { name: 'Start fresh' }).click();
    await win.getByRole('dialog').getByRole('button', { name: 'Start fresh' }).click();
    await expect.poll(async () => (await world!.invoke('sessions:get', { id: chatSessionId! }))?.archived, soon).toBe(true);
    await expect.poll(() => pane(0).getByText('On it.', { exact: true }).count(), soon).toBe(0);
    expect(await shown()).toEqual(['Desktop Dev', expect.stringContaining('Release notes')]);
    expect(await pane(0).getAttribute('class')).toContain('active');
    expect(Math.abs((await pane(0).boundingBox())!.width - width)).toBeLessThan(2);
    await pane(1).getByText('Here are the release notes.').waitFor();
    await shot('split-fresh');
  }, 240_000);

  it('B-40 to B-42: keeps finished work calmly, asks about forgotten files, and removes what it kept with a restore point', async () => {
    const work: Record<string, string> = {
      Combine: 'for i in 1 2 3; do echo $i > part$i.txt; git add -A; git commit -qm "Part $i"; done',
      Tune: 'echo draft > waves.md && echo draft > towers.md'
    };
    const about = (turn: ModelTurn) => turn.prompt.includes('Tune') ? 'Tune' : 'Combine';
    const { win, shot } = await open({
      answer: (turn) => {
        if (!isBot(turn)) return turn.step ? { text: 'The build runs. I left it here to try out.' } : { text: 'On it.', calls: [{ tool: 'Bash', args: { description: 'Work', command: work[about(turn)] } }] };
        if (told(turn, 'finished a turn') && !turn.step) return { calls: [{ tool: 'finish_job', args: { job: jobIn(turn.prompt), outcome: 'done', summary: 'It is ready.' } }] };
        if (turn.prompt.includes('Updates from Vocs Code')) return { text: `${about(turn)} is ready.` };
        return turn.step ? { text: 'Started.' } : { calls: [{ tool: 'start_job', args: { project: path.basename(world!.project), title: `${about(turn)} it`, brief: `${about(turn)} it.` } }] };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Game Dev');
    const named = async (title: string) => (await jobs()).find((job) => job.title === title);
    const row = win.getByTestId('bot-row').first();

    // What happened on 28 December: a build that was left to play with looked like a problem.
    await say(win, 'Combine the ready work');
    await expect.poll(async () => (await named('Combine it'))?.cleanup, soon).toMatchObject({ state: 'blocked', why: 'commits', calm: true });
    const ended = win.getByRole('region', { name: 'Ended' }).getByRole('article');
    await ended.getByText('Not merged: 3 commits are kept in its folder and branch.').waitFor();
    expect(await ended.getByRole('button').allTextContents()).toEqual(['Open session', 'Remove kept work']);
    await win.getByText('Combine is ready.').first().waitFor();
    expect(await win.getByText('Needs you').count()).toBe(0);
    expect(await win.locator('.segment-dot').count()).toBe(0);
    // No open job is left, but what happened to it is still listed until you write again.
    expect(await win.getByTestId('ongoing-job').evaluateAll((items) => (items as HTMLElement[]).map((item) => item.dataset.status))).toEqual(['kept']);
    await shot('work-kept');

    await say(win, 'Tune the balance');
    await expect.poll(async () => (await named('Tune it'))?.cleanup, soon).toMatchObject({ state: 'blocked', why: 'files' });
    const asks = win.getByRole('region', { name: 'Needs you' }).getByRole('article');
    await asks.getByText('2 files were never committed: towers.md, waves.md. Choose whether to keep or remove them.').waitFor();
    await expect.poll(() => row.getAttribute('data-status')).toBe('awaiting');
    expect(await win.locator('.segment-dot').getAttribute('title')).toBe('1 waiting for you');
    await asks.getByRole('button', { name: 'Keep work' }).click();
    await expect.poll(() => win.getByText('Needs you', { exact: true }).count()).toBe(0);
    const tune = win.getByTestId('ongoing-job').filter({ hasText: 'Tune it' });
    await expect.poll(() => tune.getAttribute('data-status'), soon).toBe('kept');
    // The only job listed starts open.
    await expect.poll(() => tune.locator('ol').innerText()).toMatch(/Cleanup blocked — needs your input[^]*Work kept/);
    expect(await win.locator('.segment-dot').count()).toBe(0);
    expect(worktrees()).toBe(3);

    const { worktree } = (await named('Combine it'))!;
    const card = ended.filter({ hasText: 'Combine it' });
    await card.getByRole('button', { name: 'Remove kept work' }).click();
    const says = win.getByTestId('bot-removes');
    await says.waitFor();
    const lines = await says.locator('li').allTextContents();
    expect(lines).toHaveLength(3);
    expect(lines.slice(1)).toEqual([`the branch ${worktree!.branch}`, '3 commits that are not merged']);
    expect(await says.textContent()).toContain('for 30 days');
    await win.getByRole('button', { name: 'Remove work', exact: true }).last().click();
    await expect.poll(async () => (await named('Combine it'))?.cleanup?.state, soon).toBe('done');
    expect(await there(worktree!.path)).toBe(false);
    expect(git(world!.project, 'branch', '--list', worktree!.branch)).toBe('');
    await card.getByRole('button', { name: 'Restore' }).click();
    await expect.poll(() => git(world!.project, 'branch', '--list', worktree!.branch), soon).toContain(worktree!.branch);
    expect(git(world!.project, 'show', `${worktree!.branch}:part3.txt`)).toBe('3');
  }, 180_000);

  it('B-49: loads the last good copy when the saved bots are damaged, says so once, and starts nothing', async () => {
    const { win, dir, project, shot } = await open({ answer: () => ({ text: 'Hello.' }) });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Keeper');
    const file = path.join(dir, 'data', BOT_STORE_FILENAME);
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { bots: { id: string }[]; jobs: object[] };
    const waiting = { id: 'job_aaaaaa', botId: saved.bots[0]!.id, title: 'Fix the sidebar', brief: 'Fix it.', projectRoot: project, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} };
    await world!.app.close();
    // As it closed, the app brought the copy up to date.
    expect(JSON.parse(await fs.readFile(`${file}.last-good.tmp`, 'utf8'))).toMatchObject({ bots: [{ name: 'Keeper' }] });
    await fs.writeFile(`${file}.last-good.tmp`, JSON.stringify({ ...saved, jobs: [waiting], savedAt: Date.now() - 3 * 60 * 60_000 }));
    await fs.writeFile(file, '');
    await world!.relaunch({ closed: true });
    const { win: next } = world!;
    const toast = next.locator('.toast', { hasText: 'Your saved bots were damaged' });
    await toast.waitFor(soon);
    expect(await toast.innerText()).toMatch(/3h old\)\. Newer changes may be missing/);
    await tab(next, 'Bots').click();
    await next.getByTestId('bot-tree').getByText('Keeper').waitFor(soon);
    await next.screenshot({ path: path.join(shots, 'bots-last-good.png') });
    expect(await jobs()).toMatchObject([{ id: 'job_aaaaaa', sessionIds: [], attention: { kind: 'start' } }]);
    expect(worktrees()).toBe(1);
    expect((await fs.readdir(path.join(dir, 'data'))).filter((name) => name.includes('damaged'))).toHaveLength(1);
    await toast.click();
    await toast.waitFor({ state: 'detached' });

    await world!.relaunch();
    await tab(world!.win, 'Bots').click();
    await world!.win.getByTestId('bot-tree').getByText('Keeper').waitFor(soon);
    expect(await world!.win.locator('.toast', { hasText: 'damaged' }).count()).toBe(0);
    await shot('last-good-later');
  }, 120_000);

  it('B-23: shows what old worktrees still hold, and removes only what you tick', async () => {
    const { win, shot } = await open({ answer: () => ({ text: 'OK.' }), settings: { uiMode: 'standard' } });
    const old = path.join(world!.project, '.vocs-code', 'worktrees');
    const add = (name: string) => { git(world!.project, 'worktree', 'add', '-qb', `vocscode/${name}`, path.join(old, name)); return path.join(old, name); };
    const landed = add('landed');
    await fs.mkdir(path.join(landed, 'node_modules'));
    await fs.writeFile(path.join(landed, 'node_modules', 'big.js'), 'x');
    // Three days old: one made today is listed but not ticked.
    const admin = git(landed, 'rev-parse', '--path-format=absolute', '--git-dir');
    const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    for (const name of ['HEAD', 'index', path.join('logs', 'HEAD')]) await fs.utimes(path.join(admin, name), past, past);
    add('today');
    const unique = add('unique');
    await fs.writeFile(path.join(unique, 'idea.txt'), 'only here\n');
    git(unique, 'add', '-A');
    git(unique, 'commit', '-qm', 'An idea');

    await tab(win, 'Bots').click();
    await makeBot(win, 'Keeper');
    await win.getByRole('button', { name: 'Review desktop' }).click();
    const dialog = win.getByRole('dialog', { name: 'Leftovers in desktop' });
    const row = (name: string) => dialog.getByTestId('leftover').filter({ has: win.getByRole('checkbox', { name, exact: true }) });
    await row('landed').waitFor(soon);
    expect(await row('landed').getByRole('checkbox').isChecked()).toBe(true);
    for (const name of ['today', 'unique']) expect(await row(name).getByRole('checkbox').isChecked(), name).toBe(false);
    await shot('leftovers');
    await dialog.getByRole('button', { name: 'Remove 1' }).click();
    await win.getByRole('button', { name: 'Remove', exact: true }).click();
    await dialog.getByText(/^Removed 1\./).waitFor(soon);
    expect(await there(landed)).toBe(false);
    expect(await there(path.join(unique, 'idea.txt'))).toBe(true);
    expect(git(world!.project, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', 'vocscode/today', 'vocscode/unique']);

    // Zen's narrow rail keeps each bot's face and every list's name.
    await win.keyboard.press('Escape');
    await world!.invoke('settings:update', { uiMode: 'zen' });
    await win.locator('.sidebar').hover();
    await win.getByTestId('bot-row').locator('.bot-avatar').waitFor();
    await shot('zen');
  }, 120_000);

  it('B-14, B-17: cleans up worktrees with an Electron in them, one it had looked through and one it was deleting when it closed', async () => {
    const { win } = await open({ answer: () => ({ text: 'OK.' }) });
    const { dir, project } = world!;
    await tab(win, 'Bots').click();
    await makeBot(win, 'Tidy');
    const resources = path.join('node_modules', 'electron', 'dist', 'resources');
    const archive = path.join(resources, 'default_app.asar');
    const electron = path.join(__dirname, '..', archive);
    const trees = path.join(project, '.vocs-code', 'worktrees');
    const make = async (name: string): Promise<string> => {
      const place = path.join(trees, name);
      git(project, 'worktree', 'add', '-q', '-b', `vocscode/${name}`, place);
      await fs.mkdir(path.join(place, resources), { recursive: true });
      await fs.copyFile(electron, path.join(place, archive));
      return place;
    };
    const [whole, cut] = [await make('whole'), await make('cut')];
    // What was left on the user's PC: moved aside, checked, and all but this one file deleted.
    const holding = path.join(trees, '.vocs-removing-CHMd4G');
    const staged = path.join(holding, 'cut');
    await fs.mkdir(holding);
    git(project, 'worktree', 'move', cut, staged);
    await fs.writeFile(path.join(holding, '.vocs-checked'), '');
    for (const name of await fs.readdir(staged)) if (name !== 'node_modules') await fs.rm(path.join(staged, name));

    const file = path.join(dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { bots: { id: string }[]; jobs: object[] };
    const job = (id: string, name: string, place: string, cleanup: object) => ({
      id, botId: saved.bots[0]!.id, title: name, brief: name, projectRoot: project, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {},
      worktree: { path: path.join(trees, name), branch: `vocscode/${name}`, base: git(project, 'rev-parse', 'main') }, ended: { outcome: 'finished', summary: 'Done.', at: 1 }, cleanup: { at: 1, ...cleanup }, ...(place === cut ? { moved: [staged] } : {})
    });
    saved.jobs = [job('job_aaaaaa', 'whole', whole, { state: 'blocked', why: 'locked', reason: 'Not yet.' }), job('job_bbbbbb', 'cut', cut, { state: 'pending' })];
    await fs.writeFile(file, JSON.stringify(saved));

    await world!.relaunch();
    await expect.poll(async () => (await jobs()).find(({ id }) => id === 'job_bbbbbb')?.cleanup, { timeout: 20_000 }).toMatchObject({ state: 'done' });
    expect(await there(holding)).toBe(false);

    // Looking through a folder must not leave its files open: Windows would let nobody move or delete it any more.
    const session = await world!.invoke('sessions:create', { title: 'A look', config: { harness: 'claude', projectRoot: project, permissionMode: 'ask' }, checkoutBranch: 'vocscode/whole' });
    const { size } = await fs.stat(electron);
    expect(await world!.invoke('fs:list', { sessionId: session.id, relPath: resources })).toMatchObject([{ name: 'default_app.asar', isDir: false, size }]);
    expect(await world!.invoke('fs:resolve', { sessionId: session.id, path: archive.replaceAll('\\', '/') })).toMatchObject({ status: 'resolved', kind: 'file' });
    await world!.invoke('sessions:archive', { id: session.id, archived: true });
    await world!.invoke('bots:job', { id: 'job_aaaaaa', action: 'clean' });
    expect((await jobs()).find(({ id }) => id === 'job_aaaaaa')?.cleanup).toMatchObject({ state: 'done' });
    expect(await fs.readdir(trees)).toEqual([]);
    expect(worktrees()).toBe(1);
    expect(git(project, 'branch', '--format=%(refname:short)')).toBe('main');
  }, 120_000);
});
